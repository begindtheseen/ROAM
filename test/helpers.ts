import { JsonStore } from '../src/store.ts';
import { TourEngine, type StoreShape, type TourEngineOptions } from '../src/tour-engine.ts';
import { loadTourFile } from '../src/tours/loader.ts';
import type { Tour } from '../src/tours/schema.ts';
import type { Fix } from '../src/telemetry/types.ts';

export const austin: Tour = await loadTourFile(new URL('../tours/austin-classic.json', import.meta.url).pathname);

export function engineFor(tour: Tour = austin, opts: TourEngineOptions = {}) {
  const store = JsonStore.memory<StoreShape>({ sessions: {} });
  return { engine: new TourEngine(new Map([[tour.id, tour]]), store, opts), store };
}

/** Deterministic PRNG (mulberry32) so jitter tests are reproducible. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const fix = (vin: string, lat: number, lon: number, ts: number, extra: Partial<Fix> = {}): Fix => ({
  vin,
  lat,
  lon,
  ts,
  source: 'simulator',
  ...extra,
});
