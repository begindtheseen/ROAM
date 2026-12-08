import {
  bearing,
  destination,
  haversine,
  segmentCircleEntry,
  segmentProximity,
  type LatLon,
} from './geo.ts';
import type { Fix } from './telemetry/types.ts';

/**
 * Geofence detection tuned for Fleet Telemetry's sampling reality:
 *
 *  - Location arrives every ~10 s. At 30 mph a car covers ~134 m (~440 ft)
 *    between samples, so a 60 m fence can be driven straight through without
 *    a single sample landing inside it. We therefore test the *segment*
 *    between consecutive fixes, not just the latest point.
 *  - Each fix carries roughly 150 ft (~45 m) of positional slop, which we add
 *    to every fence radius.
 *  - Grok needs a few seconds to start talking, so we also dead-reckon the
 *    car forward `leadSeconds` along its heading and raise an `approach`
 *    event when the projected path will cross the fence. The tour engine can
 *    trigger narration on approach so it starts as the landmark comes into
 *    view rather than after the car has passed it.
 *  - Exit uses a larger radius (hysteresis) so GPS jitter at the boundary
 *    does not produce enter/exit/enter chatter.
 */

export interface Fence {
  id: string;
  center: LatLon;
  radiusM: number;
}

export interface GeofenceOptions {
  /** Added to every fence radius to absorb GPS / sampling slop. */
  slopM: number;
  /** Extra distance beyond the enter radius before an exit is declared. */
  exitHysteresisM: number;
  /** How far ahead (seconds) to dead-reckon for approach detection. */
  leadSeconds: number;
  /** Do not interpolate between fixes further apart than this (car slept, tunnel, etc.). */
  maxGapSeconds: number;
  /** Fixes implying a faster jump than this are treated as GPS glitches. */
  maxPlausibleSpeedMps: number;
  /** Below this speed the car is treated as stationary (no heading, no prediction). */
  minMovingSpeedMps: number;
  /** An approach that does not become an enter within this window is forgotten. */
  approachTimeoutSeconds: number;
}

export const DEFAULT_GEOFENCE_OPTIONS: GeofenceOptions = {
  slopM: 45, // ≈150 ft
  exitHysteresisM: 60,
  leadSeconds: 20,
  maxGapSeconds: 60,
  maxPlausibleSpeedMps: 70, // ≈157 mph
  minMovingSpeedMps: 2, // ≈4.5 mph
  approachTimeoutSeconds: 90,
};

export type GeofenceEventType = 'approach' | 'enter' | 'exit';
export type Detection = 'point' | 'segment' | 'predicted';

export interface GeofenceEvent {
  type: GeofenceEventType;
  fenceId: string;
  vin: string;
  ts: number;
  detection: Detection;
  /** Distance from the latest fix to the fence centre. */
  distanceM: number;
  /** For approach events: estimated seconds until the car reaches the fence edge. */
  etaSeconds?: number;
}

export interface Kinematics {
  speedMps?: number;
  headingDeg?: number;
}

export type UpdateResult =
  | { accepted: true; events: GeofenceEvent[]; kinematics: Kinematics }
  | { accepted: false; reason: 'stale' | 'glitch'; events: [] };

interface FenceState {
  inside: boolean;
  approachedAt?: number;
}

export class GeofenceTracker {
  readonly options: GeofenceOptions;
  private last?: Fix;
  private lastHeading?: number;
  private readonly states = new Map<string, FenceState>();

  constructor(options: Partial<GeofenceOptions> = {}) {
    this.options = { ...DEFAULT_GEOFENCE_OPTIONS, ...options };
  }

  get lastFix(): Fix | undefined {
    return this.last;
  }

  /** Forget per-fence state (e.g. when a new tour starts). Keeps the last fix. */
  resetFences(): void {
    this.states.clear();
  }

  isInside(fenceId: string): boolean {
    return this.states.get(fenceId)?.inside ?? false;
  }

  update(fix: Fix, fences: readonly Fence[]): UpdateResult {
    const o = this.options;
    const prev = this.last;

    let dt = Infinity;
    let moved = 0;
    if (prev) {
      if (fix.ts <= prev.ts) return { accepted: false, reason: 'stale', events: [] };
      dt = (fix.ts - prev.ts) / 1000;
      moved = haversine(prev, fix);
      if (moved / dt > o.maxPlausibleSpeedMps) return { accepted: false, reason: 'glitch', events: [] };
    }

    const contiguous = prev !== undefined && dt <= o.maxGapSeconds;
    const speedMps = fix.speedMps ?? (contiguous ? moved / dt : undefined);
    let headingDeg = fix.headingDeg;
    if (headingDeg === undefined && contiguous && moved > 5) headingDeg = bearing(prev!, fix);
    if (headingDeg === undefined && contiguous) headingDeg = this.lastHeading;
    const moving = speedMps !== undefined && speedMps >= o.minMovingSpeedMps;

    const events: GeofenceEvent[] = [];
    const emit = (e: Omit<GeofenceEvent, 'vin' | 'ts'>) => events.push({ ...e, vin: fix.vin, ts: fix.ts });

    for (const fence of fences) {
      const enterR = fence.radiusM + o.slopM;
      const exitR = enterR + o.exitHysteresisM;
      const distanceM = haversine(fix, fence.center);
      const st = this.states.get(fence.id) ?? { inside: false };

      if (st.approachedAt !== undefined && (fix.ts - st.approachedAt) / 1000 > o.approachTimeoutSeconds) {
        st.approachedAt = undefined;
      }

      if (!st.inside) {
        if (distanceM <= enterR) {
          emit({ type: 'enter', fenceId: fence.id, detection: 'point', distanceM });
          st.inside = true;
        } else if (contiguous && segmentProximity(fence.center, prev!, fix).distanceM <= enterR) {
          // Drove through the fence between two samples.
          emit({ type: 'enter', fenceId: fence.id, detection: 'segment', distanceM });
          st.inside = distanceM <= exitR;
          if (!st.inside) {
            emit({ type: 'exit', fenceId: fence.id, detection: 'segment', distanceM });
            st.approachedAt = undefined;
          }
        } else if (moving && headingDeg !== undefined && st.approachedAt === undefined) {
          const ahead = destination(fix, headingDeg, speedMps! * o.leadSeconds);
          const tEdge = segmentCircleEntry(fence.center, fix, ahead, enterR);
          if (tEdge !== undefined) {
            emit({
              type: 'approach',
              fenceId: fence.id,
              detection: 'predicted',
              distanceM,
              etaSeconds: Math.round(tEdge * o.leadSeconds),
            });
            st.approachedAt = fix.ts;
          }
        }
      } else if (distanceM > exitR) {
        emit({ type: 'exit', fenceId: fence.id, detection: 'point', distanceM });
        st.inside = false;
        st.approachedAt = undefined;
      }

      this.states.set(fence.id, st);
    }

    this.last = fix;
    if (headingDeg !== undefined) this.lastHeading = headingDeg;
    return { accepted: true, events, kinematics: { speedMps, headingDeg } };
  }
}
