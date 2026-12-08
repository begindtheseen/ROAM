/**
 * Small, dependency-free geodesy helpers. Everything works in metres and
 * degrees. At city scale (a few km) a local equirectangular projection is
 * accurate to well under a metre, which is far below the GPS slop we have to
 * tolerate anyway.
 */

export interface LatLon {
  lat: number;
  lon: number;
}

export const EARTH_RADIUS_M = 6_371_008.8;
export const FEET_PER_METER = 3.280839895;
export const MPS_PER_MPH = 0.44704;

const toRad = (deg: number) => (deg * Math.PI) / 180;
const toDeg = (rad: number) => (rad * 180) / Math.PI;

/** Great-circle distance in metres. */
export function haversine(a: LatLon, b: LatLon): number {
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** Initial bearing from a to b, degrees clockwise from true north, 0..360. */
export function bearing(a: LatLon, b: LatLon): number {
  const φ1 = toRad(a.lat);
  const φ2 = toRad(b.lat);
  const Δλ = toRad(b.lon - a.lon);
  const y = Math.sin(Δλ) * Math.cos(φ2);
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

/** Point reached travelling `distanceM` from `start` on `bearingDeg`. */
export function destination(start: LatLon, bearingDeg: number, distanceM: number): LatLon {
  const δ = distanceM / EARTH_RADIUS_M;
  const θ = toRad(bearingDeg);
  const φ1 = toRad(start.lat);
  const λ1 = toRad(start.lon);
  const φ2 = Math.asin(Math.sin(φ1) * Math.cos(δ) + Math.cos(φ1) * Math.sin(δ) * Math.cos(θ));
  const λ2 =
    λ1 + Math.atan2(Math.sin(θ) * Math.sin(δ) * Math.cos(φ1), Math.cos(δ) - Math.sin(φ1) * Math.sin(φ2));
  return { lat: toDeg(φ2), lon: ((toDeg(λ2) + 540) % 360) - 180 };
}

/** Project to local planar metres around `origin` (x east, y north). */
function toLocal(origin: LatLon, p: LatLon): { x: number; y: number } {
  const x = toRad(p.lon - origin.lon) * Math.cos(toRad(origin.lat)) * EARTH_RADIUS_M;
  const y = toRad(p.lat - origin.lat) * EARTH_RADIUS_M;
  return { x, y };
}

export interface SegmentProximity {
  /** Shortest distance in metres from the point to the segment. */
  distanceM: number;
  /** Position along the segment of the closest point, 0 = start, 1 = end. */
  t: number;
}

/**
 * Closest approach of segment a→b to point p. Used to catch a car that drove
 * through a geofence *between* two 10-second telemetry samples.
 */
export function segmentProximity(p: LatLon, a: LatLon, b: LatLon): SegmentProximity {
  const A = toLocal(p, a);
  const B = toLocal(p, b);
  const dx = B.x - A.x;
  const dy = B.y - A.y;
  const len2 = dx * dx + dy * dy;
  let t = len2 === 0 ? 0 : -(A.x * dx + A.y * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  const cx = A.x + t * dx;
  const cy = A.y + t * dy;
  return { distanceM: Math.hypot(cx, cy), t };
}

export const metersToFeet = (m: number) => m * FEET_PER_METER;
export const metersToMiles = (m: number) => m / 1609.344;
export const mpsToMph = (mps: number) => mps / MPS_PER_MPH;

/**
 * Where along segment a→b (0..1) the path first comes within `radiusM` of
 * `center`, or undefined if it never does. 0 means a is already inside.
 */
export function segmentCircleEntry(center: LatLon, a: LatLon, b: LatLon, radiusM: number): number | undefined {
  const A = toLocal(center, a);
  const B = toLocal(center, b);
  const dx = B.x - A.x;
  const dy = B.y - A.y;
  const c = A.x * A.x + A.y * A.y - radiusM * radiusM;
  if (c <= 0) return 0;
  const qa = dx * dx + dy * dy;
  if (qa === 0) return undefined;
  const qb = 2 * (A.x * dx + A.y * dy);
  const disc = qb * qb - 4 * qa * c;
  if (disc < 0) return undefined;
  const t = (-qb - Math.sqrt(disc)) / (2 * qa);
  return t >= 0 && t <= 1 ? t : undefined;
}
