import { bearing, destination, haversine, MPS_PER_MPH, type LatLon } from '../geo.ts';
import type { Tour } from '../tours/schema.ts';
import type { Fix, TelemetryHandlers, TelemetrySource } from './types.ts';

/**
 * Generates the fixes a car would stream while driving a route: one sample
 * every `intervalSeconds` (10 s, like a real Location subscription), with
 * random positional error of up to `jitterM` (≈150 ft by default). Lets you
 * exercise the full pipeline — geofencing, Grok payloads, navigation — at a
 * desk, optionally sped up with `timeScale`.
 */

export interface SimulatorOptions {
  vin: string;
  route: LatLon[];
  speedMph?: number;
  intervalSeconds?: number;
  jitterM?: number;
  /** 1 = real time; 20 = twenty times faster. Fix timestamps always advance in simulated time. */
  timeScale?: number;
  /** Simulated seconds to pause at each route vertex (e.g. parking at a stop). */
  dwellSeconds?: number;
  startTs?: number;
  random?: () => number;
}

/** A plausible route for a tour: approach the first stop from 800 m out, then visit each stop in order. */
export function routeFromTour(tour: Tour): LatLon[] {
  const points = tour.stops.map((s) => s.navigate ?? s);
  const first = points[0]!;
  const second = points[1] ?? destination(first, 180, 1000);
  const start = destination(first, bearing(second, first), 800);
  return [start, ...points.map((p) => ({ lat: p.lat, lon: p.lon }))];
}

export function* generateFixes(o: SimulatorOptions): Generator<Fix> {
  const speed = (o.speedMph ?? 25) * MPS_PER_MPH;
  const interval = o.intervalSeconds ?? 10;
  const jitter = o.jitterM ?? 45;
  const rnd = o.random ?? Math.random;
  const dwell = o.dwellSeconds ?? 0;
  let ts = o.startTs ?? Date.now();
  const step = speed * interval;

  const noisy = (p: LatLon): LatLon => (jitter > 0 ? destination(p, rnd() * 360, rnd() * jitter) : p);
  const emit = (p: LatLon): Fix => {
    const f: Fix = { vin: o.vin, ...noisy(p), ts, source: 'simulator' };
    ts += interval * 1000;
    return f;
  };

  const route = o.route;
  if (route.length === 0) return;
  let carry = 0; // metres already travelled into the current leg at the next sample
  yield emit(route[0]!);
  for (let i = 1; i < route.length; i++) {
    const a = route[i - 1]!;
    const b = route[i]!;
    const leg = haversine(a, b);
    const brg = bearing(a, b);
    let d = step - carry;
    while (d <= leg) {
      yield emit(destination(a, brg, d));
      d += step;
    }
    carry = leg - (d - step);
    if (dwell > 0) {
      for (let t = 0; t < dwell; t += interval) yield emit(b);
      carry = 0;
    }
  }
  yield emit(route[route.length - 1]!);
}

export class SimulatorSource implements TelemetrySource {
  readonly name = 'simulator';
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private readonly o: SimulatorOptions;
  private readonly onDone?: () => void;

  constructor(options: SimulatorOptions, onDone?: () => void) {
    this.o = options;
    this.onDone = onDone;
  }

  async start(handlers: TelemetryHandlers): Promise<void> {
    const it = generateFixes(this.o);
    const delay = ((this.o.intervalSeconds ?? 10) * 1000) / (this.o.timeScale ?? 1);
    const tick = () => {
      if (this.stopped) return;
      const next = it.next();
      if (next.done) {
        this.onDone?.();
        return;
      }
      handlers.onFix(next.value);
      this.timer = setTimeout(tick, delay);
    };
    tick();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }
}
