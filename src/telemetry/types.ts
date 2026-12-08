import type { LatLon } from '../geo.ts';

/** One location sample for one vehicle, normalised from any telemetry source. */
export interface Fix extends LatLon {
  vin: string;
  /** Sample time, epoch ms (vehicle time if provided, else receive time). */
  ts: number;
  /** Ground speed in m/s if the source provided it (VehicleSpeed signal). */
  speedMps?: number;
  /** Heading in degrees if the source provided it (GpsHeading signal). */
  headingDeg?: number;
  source: 'mqtt' | 'simulator' | 'http';
}

export type ConnectivityStatus = 'connected' | 'disconnected' | 'unknown';

export interface ConnectivityEvent {
  vin: string;
  status: ConnectivityStatus;
  ts: number;
  connectionId?: string;
}

export interface TelemetryHandlers {
  onFix(fix: Fix): void;
  onConnectivity?(event: ConnectivityEvent): void;
}

/** Anything that can feed fixes into ROAM: MQTT from fleet-telemetry, a simulator, ... */
export interface TelemetrySource {
  readonly name: string;
  start(handlers: TelemetryHandlers): Promise<void>;
  stop(): Promise<void>;
}
