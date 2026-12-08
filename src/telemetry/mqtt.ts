import mqtt, { type MqttClient } from 'mqtt';
import { MPS_PER_MPH } from '../geo.ts';
import type { Logger } from '../log.ts';
import { parseConnectivity, parseJson, parseLocation, parseNumber, parseTimestamp } from './parse.ts';
import type { TelemetryHandlers, TelemetrySource } from './types.ts';

/**
 * Consumes Tesla's fleet-telemetry server through its MQTT dispatcher.
 *
 * fleet-telemetry terminates the vehicle's mutual-TLS WebSocket, decodes the
 * protobuf records and republishes them as JSON on:
 *   <topic_base>/<VIN>/v/<Field>        vehicle signals (Location, VehicleSpeed, ...)
 *   <topic_base>/<VIN>/connectivity     {ConnectionId, Status, CreatedAt}
 * Signals arrive as separate messages, so the optional speed/heading values
 * are cached and attached to the next Location fix.
 */

export interface MqttSourceOptions {
  url: string;
  topicBase: string;
  username?: string;
  password?: string;
  clientId?: string;
  /** Unit of the VehicleSpeed signal as published by fleet-telemetry. */
  speedUnit: 'mph' | 'kph';
  logger: Logger;
}

interface Aux {
  value: number;
  at: number;
}

const AUX_MAX_AGE_MS = 15_000;

export class MqttTelemetrySource implements TelemetrySource {
  readonly name = 'mqtt';
  private client?: MqttClient;
  private readonly speed = new Map<string, Aux>();
  private readonly heading = new Map<string, Aux>();
  private readonly o: MqttSourceOptions;

  constructor(options: MqttSourceOptions) {
    this.o = options;
  }

  async start(handlers: TelemetryHandlers): Promise<void> {
    const { url, username, password, topicBase, logger } = this.o;
    const client = mqtt.connect(url, {
      username,
      password,
      clientId: this.o.clientId ?? `roam-${process.pid}`,
      reconnectPeriod: 5_000,
      clean: true,
    });
    this.client = client;

    const topics = [`${topicBase}/+/v/+`, `${topicBase}/+/connectivity`];
    client.on('connect', () => {
      logger.info('mqtt.connected', { url, topics });
      client.subscribe(topics, { qos: 1 }, (err) => {
        if (err) logger.error('mqtt.subscribe_failed', { error: err.message });
      });
    });
    client.on('reconnect', () => logger.warn('mqtt.reconnecting', { url }));
    client.on('error', (err) => logger.error('mqtt.error', { error: err.message }));
    client.on('message', (topic, payload) => {
      try {
        this.route(topic, payload, handlers);
      } catch (err) {
        logger.warn('mqtt.bad_message', { topic, error: (err as Error).message });
      }
    });
  }

  /** Exposed for tests: handle one MQTT message. */
  route(topic: string, payload: Buffer | string, handlers: TelemetryHandlers): void {
    const parts = topic.split('/');
    const baseDepth = this.o.topicBase.split('/').length;
    const vin = parts[baseDepth];
    const kind = parts[baseDepth + 1];
    if (!vin) return;
    const value = parseJson(payload);
    const now = Date.now();

    if (kind === 'connectivity') {
      const c = parseConnectivity(value);
      handlers.onConnectivity?.({ vin, status: c.status, connectionId: c.connectionId, ts: c.ts ?? now });
      return;
    }
    if (kind !== 'v') return;
    const field = parts[baseDepth + 2];
    switch (field) {
      case 'VehicleSpeed': {
        const v = parseNumber(value);
        if (v !== undefined) {
          const mps = this.o.speedUnit === 'mph' ? v * MPS_PER_MPH : v / 3.6;
          this.speed.set(vin, { value: mps, at: now });
        }
        return;
      }
      case 'GpsHeading': {
        const v = parseNumber(value);
        if (v !== undefined) this.heading.set(vin, { value: ((v % 360) + 360) % 360, at: now });
        return;
      }
      case 'Location': {
        const loc = parseLocation(value);
        if (!loc) {
          this.o.logger.debug('mqtt.location_unparsed', { vin, payload: String(payload).slice(0, 200) });
          return;
        }
        const fresh = (a?: Aux) => (a && now - a.at <= AUX_MAX_AGE_MS ? a.value : undefined);
        handlers.onFix({
          vin,
          ...loc,
          ts: parseTimestamp(value) ?? now,
          speedMps: fresh(this.speed.get(vin)),
          headingDeg: fresh(this.heading.get(vin)),
          source: 'mqtt',
        });
        return;
      }
      default:
        return;
    }
  }

  async stop(): Promise<void> {
    await this.client?.endAsync();
  }
}
