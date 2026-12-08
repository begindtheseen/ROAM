import { randomUUID } from 'node:crypto';
import { haversine } from './geo.ts';
import {
  GeofenceTracker,
  type Fence,
  type GeofenceEvent,
  type GeofenceOptions,
  type Kinematics,
} from './geofence.ts';
import type { JsonStore } from './store.ts';
import type { Fix } from './telemetry/types.ts';
import type { Tour } from './tours/schema.ts';

export type StopStatus = 'pending' | 'arrived' | 'skipped';
export type SessionStatus = 'active' | 'completed' | 'stopped';
export type TelemetryHealth = 'waiting' | 'live' | 'stale' | 'disconnected';

export interface StopProgress {
  id: string;
  status: StopStatus;
  at?: number;
}

export interface FixSnapshot {
  lat: number;
  lon: number;
  ts: number;
  speedMps?: number;
  headingDeg?: number;
}

export type TriggerKind = 'tour.started' | 'stop.arrived' | 'stop.skipped' | 'driveby.passed';

export interface HistoryEntry {
  ts: number;
  eventId: string;
  kind: TriggerKind;
  ref?: string;
  delivered?: boolean;
  detail?: string;
}

export interface TourSession {
  id: string;
  vin: string;
  tourId: string;
  status: SessionStatus;
  startedAt: number;
  updatedAt: number;
  endedAt?: number;
  /** Index into tour.stops of the stop the car is currently heading to. */
  nextStopIndex: number;
  stops: StopProgress[];
  driveBysPlayed: string[];
  telemetry: TelemetryHealth;
  lastFix?: FixSnapshot;
  lastTriggerAt?: number;
  lastWakeAt?: number;
  /** Driven by the simulator: never touch the real vehicle (no wake, config or nav commands). */
  simulated?: boolean;
  history: HistoryEntry[];
}

export interface StoreShape {
  sessions: Record<string, TourSession>;
}

/** Something the tour engine wants Grok to do. Turned into a webhook by the dispatcher. */
export interface TourTrigger {
  eventId: string;
  kind: TriggerKind;
  ts: number;
  session: TourSession;
  tour: Tour;
  /** Stop being narrated (stop.arrived) or skipped-from (stop.skipped). */
  stopIndex?: number;
  driveById?: string;
  /** Stops that were bypassed on the way to this one. */
  skippedStopIds: string[];
  isFinalStop: boolean;
  geofence?: GeofenceEvent;
  kinematics?: Kinematics;
}

export interface TourEngineOptions {
  geofence?: Partial<GeofenceOptions>;
  /** Don't fire a drive-by within this many seconds of any other trigger, so Grok isn't talked over. */
  driveByQuietSeconds?: number;
  historyLimit?: number;
  now?: () => number;
}

const STOP_PREFIX = 'stop:';
const DRIVEBY_PREFIX = 'driveby:';

export class TourEngine {
  private readonly trackers = new Map<string, GeofenceTracker>();
  private readonly tours: Map<string, Tour>;
  private readonly store: JsonStore<StoreShape>;
  private readonly opts: Required<Omit<TourEngineOptions, 'geofence'>> & { geofence: Partial<GeofenceOptions> };

  constructor(tours: Map<string, Tour>, store: JsonStore<StoreShape>, options: TourEngineOptions = {}) {
    this.tours = tours;
    this.store = store;
    this.opts = {
      geofence: options.geofence ?? {},
      driveByQuietSeconds: options.driveByQuietSeconds ?? 75,
      historyLimit: options.historyLimit ?? 100,
      now: options.now ?? Date.now,
    };
  }

  getTour(id: string): Tour | undefined {
    return this.tours.get(id);
  }

  listTours(): Tour[] {
    return [...this.tours.values()];
  }

  getSession(vin: string): TourSession | undefined {
    return this.store.value.sessions[vin];
  }

  listSessions(): TourSession[] {
    return Object.values(this.store.value.sessions);
  }

  activeSessions(): TourSession[] {
    return this.listSessions().filter((s) => s.status === 'active');
  }

  async startTour(vin: string, tourId: string, opts: { simulated?: boolean } = {}): Promise<TourTrigger> {
    const tour = this.tours.get(tourId);
    if (!tour) throw new UserError(`Unknown tour "${tourId}"`);
    const now = this.opts.now();
    const tracker = this.tracker(vin);
    tracker.resetFences();
    const last = tracker.lastFix;
    const session: TourSession = {
      id: `ses_${randomUUID()}`,
      vin,
      tourId,
      status: 'active',
      startedAt: now,
      updatedAt: now,
      nextStopIndex: 0,
      stops: tour.stops.map((s) => ({ id: s.id, status: 'pending' })),
      driveBysPlayed: [],
      telemetry: last && now - last.ts < 60_000 ? 'live' : 'waiting',
      lastFix: last ? snapshot(last) : undefined,
      simulated: opts.simulated || undefined,
      history: [],
    };
    await this.store.update((d) => {
      d.sessions[vin] = session;
    });
    return this.record(session, tour, { kind: 'tour.started', skippedStopIds: [], isFinalStop: false });
  }

  async stopTour(vin: string): Promise<TourSession> {
    const session = this.requireActive(vin);
    await this.store.update(() => {
      session.status = 'stopped';
      session.endedAt = session.updatedAt = this.opts.now();
    });
    return session;
  }

  /** Driver wants to skip the stop they are heading to: route to the one after. */
  async skipStop(vin: string): Promise<TourTrigger> {
    const session = this.requireActive(vin);
    const tour = this.tours.get(session.tourId)!;
    const idx = session.nextStopIndex;
    const skipped = session.stops[idx]!;
    const isFinal = idx >= tour.stops.length - 1;
    await this.store.update(() => {
      skipped.status = 'skipped';
      skipped.at = this.opts.now();
      session.nextStopIndex = idx + 1;
      if (isFinal) {
        session.status = 'completed';
        session.endedAt = this.opts.now();
      }
    });
    return this.record(session, tour, {
      kind: 'stop.skipped',
      stopIndex: idx,
      skippedStopIds: [skipped.id],
      isFinalStop: isFinal,
    });
  }

  /** The most recent trigger for a session, rebuilt so it can be re-sent to Grok. */
  rebuildLastTrigger(vin: string): TourTrigger | undefined {
    const session = this.getSession(vin);
    if (!session) return undefined;
    const tour = this.tours.get(session.tourId)!;
    const last = session.history.at(-1);
    if (!last) return undefined;
    const stopIndex = last.ref ? tour.stops.findIndex((s) => s.id === last.ref) : undefined;
    return {
      eventId: last.eventId,
      kind: last.kind,
      ts: last.ts,
      session,
      tour,
      stopIndex: stopIndex !== undefined && stopIndex >= 0 ? stopIndex : undefined,
      driveById: last.kind === 'driveby.passed' ? last.ref : undefined,
      skippedStopIds: [],
      isFinalStop: last.kind === 'stop.arrived' && stopIndex === tour.stops.length - 1,
    };
  }

  async markDelivered(vin: string, eventId: string, delivered: boolean, detail?: string): Promise<void> {
    const entry = this.getSession(vin)?.history.find((h) => h.eventId === eventId);
    if (!entry) return;
    await this.store.update(() => {
      entry.delivered = delivered;
      if (detail) entry.detail = detail;
    });
  }

  async setTelemetryHealth(vin: string, health: TelemetryHealth, extra?: { wokeAt?: number }): Promise<void> {
    const session = this.getSession(vin);
    if (!session || session.status !== 'active') return;
    if (session.telemetry === health && !extra?.wokeAt) return;
    await this.store.update(() => {
      session.telemetry = health;
      if (extra?.wokeAt) session.lastWakeAt = extra.wokeAt;
    });
  }

  /** Feed one location sample. Returns the narration triggers it caused (usually none). */
  async handleFix(fix: Fix): Promise<TourTrigger[]> {
    const tracker = this.tracker(fix.vin);
    const session = this.getSession(fix.vin);
    const active = session?.status === 'active' ? session : undefined;
    const tour = active ? this.tours.get(active.tourId) : undefined;

    const fences = active && tour ? this.armedFences(active, tour) : [];
    const result = tracker.update(fix, fences);
    if (!result.accepted || !active || !tour) return [];

    const triggers: TourTrigger[] = [];
    const stopEvent = this.pickStopEvent(active, tour, result.events);
    if (stopEvent) {
      const { index, event } = stopEvent;
      const skippedStopIds: string[] = [];
      const isFinal = index === tour.stops.length - 1;
      await this.store.update(() => {
        for (let i = active.nextStopIndex; i < index; i++) {
          const s = active.stops[i]!;
          s.status = 'skipped';
          s.at = fix.ts;
          skippedStopIds.push(s.id);
        }
        const arrived = active.stops[index]!;
        arrived.status = 'arrived';
        arrived.at = fix.ts;
        active.nextStopIndex = index + 1;
        if (isFinal) {
          active.status = 'completed';
          active.endedAt = this.opts.now();
        }
      });
      triggers.push(
        await this.record(active, tour, {
          kind: 'stop.arrived',
          stopIndex: index,
          skippedStopIds,
          isFinalStop: isFinal,
          geofence: event,
          kinematics: result.kinematics,
        }),
      );
    } else {
      const driveBy = this.pickDriveByEvent(active, tour, result.events, fix.ts);
      if (driveBy) {
        await this.store.update(() => {
          active.driveBysPlayed.push(driveBy.id);
        });
        triggers.push(
          await this.record(active, tour, {
            kind: 'driveby.passed',
            driveById: driveBy.id,
            skippedStopIds: [],
            isFinalStop: false,
            geofence: driveBy.event,
            kinematics: result.kinematics,
          }),
        );
      }
    }

    await this.store.update(() => {
      active.lastFix = { ...snapshot(fix), ...result.kinematics };
      active.telemetry = 'live';
      active.updatedAt = this.opts.now();
    });
    return triggers;
  }

  /** Distance in metres from the session's last fix to its next stop. */
  distanceToNextStop(session: TourSession): number | undefined {
    const tour = this.tours.get(session.tourId);
    const next = tour?.stops[session.nextStopIndex];
    if (!next || !session.lastFix) return undefined;
    return haversine(session.lastFix, next);
  }

  private armedFences(session: TourSession, tour: Tour): Fence[] {
    const fences: Fence[] = [];
    for (let i = session.nextStopIndex; i < tour.stops.length; i++) {
      const s = tour.stops[i]!;
      fences.push({ id: STOP_PREFIX + i, center: s, radiusM: s.radiusM ?? tour.defaults.radiusM });
    }
    for (const d of tour.driveBys) {
      if (session.driveBysPlayed.includes(d.id)) continue;
      fences.push({ id: DRIVEBY_PREFIX + d.id, center: d, radiusM: d.radiusM ?? tour.defaults.radiusM });
    }
    return fences;
  }

  /**
   * The current target stop may trigger on a predicted approach (if the tour
   * allows) or an actual entry. A *later* stop only triggers on an actual
   * entry: that is the driver going off-script and we skip ahead, but we do
   * not want a dead-reckoned guess to throw away stops.
   */
  private pickStopEvent(
    session: TourSession,
    tour: Tour,
    events: GeofenceEvent[],
  ): { index: number; event: GeofenceEvent } | undefined {
    let best: { index: number; event: GeofenceEvent } | undefined;
    for (const e of events) {
      if (!e.fenceId.startsWith(STOP_PREFIX)) continue;
      const index = Number(e.fenceId.slice(STOP_PREFIX.length));
      const isTarget = index === session.nextStopIndex;
      const fires = e.type === 'enter' || (e.type === 'approach' && isTarget && tour.defaults.trigger === 'approach');
      if (!fires) continue;
      if (!best || index < best.index) best = { index, event: e };
    }
    return best;
  }

  private pickDriveByEvent(
    session: TourSession,
    tour: Tour,
    events: GeofenceEvent[],
    now: number,
  ): { id: string; event: GeofenceEvent } | undefined {
    if (session.lastTriggerAt !== undefined && (now - session.lastTriggerAt) / 1000 < this.opts.driveByQuietSeconds) {
      return undefined;
    }
    for (const e of events) {
      if (!e.fenceId.startsWith(DRIVEBY_PREFIX)) continue;
      if (e.type === 'exit') continue;
      if (e.type === 'approach' && tour.defaults.trigger !== 'approach') continue;
      return { id: e.fenceId.slice(DRIVEBY_PREFIX.length), event: e };
    }
    return undefined;
  }

  private async record(
    session: TourSession,
    tour: Tour,
    t: Omit<TourTrigger, 'eventId' | 'ts' | 'session' | 'tour'>,
  ): Promise<TourTrigger> {
    const trigger: TourTrigger = { ...t, eventId: `evt_${randomUUID()}`, ts: this.opts.now(), session, tour };
    const ref =
      t.driveById ?? (t.stopIndex !== undefined ? tour.stops[t.stopIndex]?.id : undefined);
    await this.store.update(() => {
      session.lastTriggerAt = t.geofence ? t.geofence.ts : trigger.ts;
      session.updatedAt = trigger.ts;
      session.history.push({ ts: trigger.ts, eventId: trigger.eventId, kind: t.kind, ref });
      if (session.history.length > this.opts.historyLimit) session.history.splice(0, session.history.length - this.opts.historyLimit);
    });
    return trigger;
  }

  private requireActive(vin: string): TourSession {
    const s = this.getSession(vin);
    if (!s || s.status !== 'active') throw new UserError(`No active tour for vehicle ${vin}`);
    return s;
  }

  private tracker(vin: string): GeofenceTracker {
    let t = this.trackers.get(vin);
    if (!t) {
      t = new GeofenceTracker(this.opts.geofence);
      this.trackers.set(vin, t);
    }
    return t;
  }
}

/** An error caused by the caller's request (bad tour id, no session...). */
export class UserError extends Error {}

function snapshot(fix: Fix): FixSnapshot {
  return { lat: fix.lat, lon: fix.lon, ts: fix.ts, speedMps: fix.speedMps, headingDeg: fix.headingDeg };
}
