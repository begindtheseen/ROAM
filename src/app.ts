import { readFile } from 'node:fs/promises';
import { buildGrokPayload, type GrokTourPayload } from './grok/payload.ts';
import type { DeliveryResult, GrokWebhookClient } from './grok/webhook.ts';
import type { Logger } from './log.ts';
import type { TeslaFleetClient } from './tesla/fleet-api.ts';
import { buildTelemetryConfig, type TelemetryPlanOptions } from './tesla/telemetry-config.ts';
import type { ConnectivityEvent, Fix, TelemetryHandlers } from './telemetry/types.ts';
import { UserError, type TourEngine, type TourSession, type TourTrigger } from './tour-engine.ts';

export interface RoamAppOptions {
  engine: TourEngine;
  webhook: GrokWebhookClient;
  tesla?: TeslaFleetClient;
  logger: Logger;
  navFallback: 'off' | 'on_failure' | 'always';
  telemetryLifecycle: 'per_tour' | 'persistent';
  /** Needed to (re)configure streaming; omit to manage it out of band. */
  telemetryPlan?: Omit<TelemetryPlanOptions, 'caPem'> & { caPath: string };
  staleSeconds: number;
  autoWake: boolean;
  autoWakeMinIntervalSeconds: number;
}

export interface DispatchRecord {
  trigger: TourTrigger;
  payload: GrokTourPayload;
  result: DeliveryResult;
  navFallback?: 'sent' | 'failed' | 'skipped';
}

/**
 * Orchestrates ROAM: telemetry in → geofence/tour engine → Grok webhook out,
 * plus the vehicle-side lifecycle (streaming config, wake-ups, nav fallback).
 */
export class RoamApp implements TelemetryHandlers {
  readonly engine: TourEngine;
  private readonly o: RoamAppOptions;
  private readonly queues = new Map<string, Promise<unknown>>();
  private monitor?: NodeJS.Timeout;
  private readonly listeners = new Set<(r: DispatchRecord) => void>();

  constructor(options: RoamAppOptions) {
    this.o = options;
    this.engine = options.engine;
  }

  /** Subscribe to every dispatched trigger (used by the CLI simulator and tests). */
  onDispatch(fn: (r: DispatchRecord) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  // --- TelemetryHandlers --------------------------------------------------

  onFix = (fix: Fix): void => {
    this.serial(fix.vin, async () => {
      const triggers = await this.engine.handleFix(fix);
      for (const t of triggers) await this.dispatch(t);
    });
  };

  onConnectivity = (e: ConnectivityEvent): void => {
    this.o.logger.info('telemetry.connectivity', { vin: redact(e.vin), status: e.status });
    if (e.status === 'disconnected') void this.engine.setTelemetryHealth(e.vin, 'disconnected');
  };

  // --- Tour control ----------------------------------------------------------

  async startTour(
    vin: string,
    tourId: string,
    opts: { simulated?: boolean } = {},
  ): Promise<{ session: TourSession; streaming: string }> {
    if (!this.engine.getTour(tourId)) throw new UserError(`Unknown tour "${tourId}"`);
    const streaming = opts.simulated ? 'simulated' : await this.ensureStreaming(vin);
    const trigger = await this.engine.startTour(vin, tourId, opts);
    this.serial(vin, () => this.dispatch(trigger));
    return { session: trigger.session, streaming };
  }

  async stopTour(vin: string): Promise<TourSession> {
    const session = await this.engine.stopTour(vin);
    if (!session.simulated) await this.releaseStreaming(vin);
    return session;
  }

  async skipStop(vin: string): Promise<TourSession> {
    const trigger = await this.engine.skipStop(vin);
    this.serial(vin, () => this.dispatch(trigger));
    return trigger.session;
  }

  /** Re-send the last trigger, e.g. if Grok was busy. Uses a fresh webhook-id so it isn't de-duplicated. */
  async replayLast(vin: string): Promise<DispatchRecord> {
    const trigger = this.engine.rebuildLastTrigger(vin);
    if (!trigger) throw new UserError(`Nothing to replay for ${vin}`);
    return this.serial(vin, () => this.dispatch(trigger, `${trigger.eventId}_replay_${Date.now()}`));
  }

  // --- Dispatch -------------------------------------------------------------

  private async dispatch(trigger: TourTrigger, webhookId = trigger.eventId): Promise<DispatchRecord> {
    const vin = trigger.session.vin;
    const payload = buildGrokPayload(trigger);
    const log = this.o.logger.child({ vin: redact(vin), event: trigger.kind, eventId: trigger.eventId });
    log.info('tour.trigger', {
      landmark: payload.current_landmark?.name,
      next: payload.next_stop?.name,
      detection: payload.vehicle.detection,
    });

    const result = await this.o.webhook.send(payload, webhookId);
    await this.engine.markDelivered(vin, trigger.eventId, result.ok, result.ok ? undefined : result.error);

    const record: DispatchRecord = { trigger, payload, result };
    const nav = payload.actions.find((a) => a.type === 'navigate');
    const wantFallback =
      nav &&
      !trigger.session.simulated &&
      (this.o.navFallback === 'always' || (this.o.navFallback === 'on_failure' && !result.ok));
    if (wantFallback && nav?.type === 'navigate') {
      if (!this.o.tesla?.configured) {
        record.navFallback = 'skipped';
        log.warn('nav.fallback_unavailable', { reason: 'Tesla API not configured' });
      } else {
        try {
          await this.o.tesla.navigateToCoordinates(vin, nav.lat, nav.lon);
          record.navFallback = 'sent';
          log.info('nav.fallback_sent', { to: nav.name });
        } catch (err) {
          record.navFallback = 'failed';
          log.error('nav.fallback_failed', { error: (err as Error).message });
        }
      }
    }

    if (trigger.session.status !== 'active' && !trigger.session.simulated) await this.releaseStreaming(vin);
    for (const fn of this.listeners) fn(record);
    return record;
  }

  /** Run tasks for one vehicle strictly in order so narrations never overtake each other. */
  private serial<T>(vin: string, task: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(vin) ?? Promise.resolve();
    const next = prev.then(task, task);
    const settled = next.catch((err) => {
      this.o.logger.error('dispatch.failed', { vin: redact(vin), error: (err as Error).message });
    });
    this.queues.set(vin, settled);
    void settled.then(() => {
      if (this.queues.get(vin) === settled) this.queues.delete(vin);
    });
    return next;
  }

  /** Resolves when every queued task for every vehicle has finished. */
  async idle(): Promise<void> {
    while (this.queues.size) await Promise.all(this.queues.values());
  }

  // --- Vehicle lifecycle ------------------------------------------------------

  /**
   * Make sure the car is streaming Location to our server. Handles the
   * 5-streaming-apps-per-vehicle cap explicitly so the failure is legible.
   */
  private async ensureStreaming(vin: string): Promise<string> {
    const tesla = this.o.tesla;
    const plan = this.o.telemetryPlan;
    if (!tesla?.configured) return 'unmanaged (Tesla API not configured)';
    const log = this.o.logger.child({ vin: redact(vin) });

    const status = await tesla.getTelemetryConfig(vin);
    const ours = plan && status.config?.hostname === plan.hostname;
    if (status.key_paired === false) {
      throw new UserError('Virtual key not paired: open https://tesla.com/_ak/<your-domain> on the phone with the Tesla app and approve it.');
    }
    if (status.limit_reached && !ours) {
      throw new UserError('This car already has the maximum of 5 Fleet Telemetry apps. Remove one in the Tesla app (Security > Third-Party Apps) and retry.');
    }

    if (!ours && this.o.telemetryLifecycle === 'persistent') {
      log.warn('telemetry.not_configured', { hint: 'run `npm run cli -- telemetry:configure <VIN>`' });
    }
    if (!ours && plan && (this.o.telemetryLifecycle === 'per_tour' || !status.config)) {
      const caPem = await readFile(plan.caPath, 'utf8');
      const res = await tesla.createTelemetryConfig([vin], buildTelemetryConfig({ ...plan, caPem }));
      const reasons = Object.entries(res.skipped_vehicles ?? {})
        .filter(([, vins]) => Array.isArray(vins) && vins.includes(vin))
        .map(([reason]) => reason);
      if (reasons.includes('max_configs')) {
        throw new UserError('Tesla rejected the streaming config: the car already has 5 Fleet Telemetry apps.');
      }
      if (reasons.length) {
        throw new UserError(`Tesla skipped this vehicle when configuring telemetry: ${reasons.join(', ')}`);
      }
      log.info('telemetry.configured', { hostname: plan.hostname, lifecycle: this.o.telemetryLifecycle });
    }

    try {
      const v = await tesla.getVehicle(vin);
      if (v.state !== 'online') {
        await tesla.wakeUp(vin);
        await this.engine.setTelemetryHealth(vin, 'waiting', { wokeAt: Date.now() });
        log.info('vehicle.wake_requested', { state: v.state });
        return `configured; waking car (was ${v.state})`;
      }
    } catch (err) {
      log.warn('vehicle.state_check_failed', { error: (err as Error).message });
    }
    return ours ? (status.synced ? 'streaming (synced)' : 'configured, waiting for car to sync') : 'configured';
  }

  private async releaseStreaming(vin: string): Promise<void> {
    if (this.o.telemetryLifecycle !== 'per_tour' || !this.o.tesla?.configured) return;
    try {
      await this.o.tesla.deleteTelemetryConfig(vin);
      this.o.logger.info('telemetry.released', { vin: redact(vin) });
    } catch (err) {
      this.o.logger.warn('telemetry.release_failed', { vin: redact(vin), error: (err as Error).message });
    }
  }

  /**
   * Telemetry only flows while the car is awake. Watch for silence during
   * an active tour, flag it, and optionally wake the car (rate-limited,
   * because wakes are billed and Tesla throttles them).
   */
  startMonitor(intervalMs = 10_000): void {
    this.monitor = setInterval(() => void this.checkHealth(), intervalMs);
    this.monitor.unref();
  }

  async checkHealth(now = Date.now()): Promise<void> {
    for (const s of this.engine.activeSessions()) {
      const age = s.lastFix ? (now - s.lastFix.ts) / 1000 : (now - s.startedAt) / 1000;
      if (age < this.o.staleSeconds) continue;
      if (s.telemetry !== 'stale' && s.telemetry !== 'disconnected') {
        this.o.logger.warn('telemetry.stale', { vin: redact(s.vin), ageS: Math.round(age) });
        await this.engine.setTelemetryHealth(s.vin, 'stale');
      }
      const sinceWake = s.lastWakeAt ? (now - s.lastWakeAt) / 1000 : Infinity;
      if (!s.simulated && this.o.autoWake && this.o.tesla?.configured && sinceWake >= this.o.autoWakeMinIntervalSeconds) {
        try {
          await this.engine.setTelemetryHealth(s.vin, 'stale', { wokeAt: now });
          await this.o.tesla.wakeUp(s.vin);
          this.o.logger.info('vehicle.auto_wake', { vin: redact(s.vin) });
        } catch (err) {
          this.o.logger.warn('vehicle.auto_wake_failed', { vin: redact(s.vin), error: (err as Error).message });
        }
      }
    }
  }

  stop(): void {
    if (this.monitor) clearInterval(this.monitor);
  }
}

/** Never log full VINs. */
export function redact(vin: string): string {
  return vin.length > 6 ? `…${vin.slice(-6)}` : vin;
}
