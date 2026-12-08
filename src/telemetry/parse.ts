import type { LatLon } from '../geo.ts';
import type { ConnectivityStatus } from './types.ts';

/**
 * fleet-telemetry's MQTT dispatcher publishes each field as JSON on
 * `<topic_base>/<VIN>/v/<Field>`. The exact value shape depends on the
 * server version and on `prefer_typed` in the vehicle config, so these
 * parsers accept every shape we know of rather than one.
 */

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

function pick(o: Obj, ...keys: string[]): unknown {
  for (const k of keys) if (k in o) return o[k];
  return undefined;
}

function num(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return undefined;
}

export function parseJson(raw: Buffer | string): unknown {
  const s = typeof raw === 'string' ? raw : raw.toString('utf8');
  try {
    return JSON.parse(s);
  } catch {
    return s; // bare strings are legal field values
  }
}

/** Unwrap `{ value: ... }`, `{ locationValue: ... }`, `{ doubleValue: ... }` style wrappers. */
function unwrap(v: unknown): unknown {
  let cur = v;
  for (let i = 0; i < 4 && isObj(cur); i++) {
    const inner = pick(cur, 'value', 'Value', 'locationValue', 'location_value', 'LocationValue');
    if (inner === undefined) break;
    cur = inner;
  }
  return cur;
}

export function parseLocation(v: unknown): LatLon | null {
  const u = unwrap(v);
  let lat: number | undefined;
  let lon: number | undefined;
  if (isObj(u)) {
    lat = num(pick(u, 'latitude', 'Latitude', 'lat'));
    lon = num(pick(u, 'longitude', 'Longitude', 'lon', 'lng'));
  } else if (typeof u === 'string') {
    const m = u.match(/(-?\d+(?:\.\d+)?)[^\d-]+(-?\d+(?:\.\d+)?)/);
    if (m) {
      lat = Number(m[1]);
      lon = Number(m[2]);
    }
  }
  if (lat === undefined || lon === undefined) return null;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  if (lat === 0 && lon === 0) return null; // "no fix" sentinel
  return { lat, lon };
}

export function parseNumber(v: unknown): number | undefined {
  const u = unwrap(v);
  if (isObj(u)) {
    return num(pick(u, 'doubleValue', 'floatValue', 'intValue', 'longValue', 'stringValue', 'double_value', 'float_value', 'int_value'));
  }
  return num(u);
}

/** A vehicle-side timestamp if the payload carries one, else undefined. */
export function parseTimestamp(v: unknown): number | undefined {
  if (!isObj(v)) return undefined;
  const t = pick(v, 'createdAt', 'CreatedAt', 'created_at', 'timestamp', 'ts');
  if (typeof t === 'number') return t > 1e12 ? t : t * 1000;
  if (typeof t === 'string') {
    const n = Number(t);
    if (Number.isFinite(n)) return n > 1e12 ? n : n * 1000;
    const d = Date.parse(t);
    if (!Number.isNaN(d)) return d;
  }
  return undefined;
}

export function parseConnectivity(v: unknown): { status: ConnectivityStatus; connectionId?: string; ts?: number } {
  const o = isObj(v) ? v : {};
  const raw = String(pick(o, 'Status', 'status') ?? '').toLowerCase();
  const status: ConnectivityStatus = raw.includes('disconnect') ? 'disconnected' : raw.includes('connect') ? 'connected' : 'unknown';
  const id = pick(o, 'ConnectionId', 'connectionId', 'connection_id');
  return { status, connectionId: typeof id === 'string' ? id : undefined, ts: parseTimestamp(o) };
}
