import assert from 'node:assert/strict';
import { test } from 'node:test';
import { destination } from '../src/geo.ts';
import { GeofenceTracker, type Fence } from '../src/geofence.ts';
import { fix } from './helpers.ts';

const center = { lat: 30.27472, lon: -97.74035 };
const fence: Fence = { id: 'f', center, radiusM: 50 };
const V = 'VIN1';
const at = (bearingDeg: number, m: number) => destination(center, bearingDeg, m);

test('point inside radius + slop → enter', () => {
  const g = new GeofenceTracker({ slopM: 45 });
  const p = at(0, 90); // outside 50 m radius but inside 95 m with slop
  const r = g.update(fix(V, p.lat, p.lon, 0), [fence]);
  assert.ok(r.accepted);
  assert.deepEqual(r.events.map((e) => [e.type, e.detection]), [['enter', 'point']]);
});

test('car that drives through the fence between two 10 s samples is still caught', () => {
  const g = new GeofenceTracker({ slopM: 45, leadSeconds: 0 });
  // 45 mph ≈ 20 m/s → 200 m between samples; both samples well outside the fence.
  const a = at(270, 110);
  const b = at(90, 110);
  assert.equal(g.update(fix(V, a.lat, a.lon, 0), [fence]).events.length, 0);
  const r = g.update(fix(V, b.lat, b.lon, 10_000), [fence]);
  assert.equal(r.events[0]?.type, 'enter');
  assert.equal(r.events[0]?.detection, 'segment');
});

test('predicted approach fires before the car reaches the fence', () => {
  const g = new GeofenceTracker({ slopM: 45, leadSeconds: 20 });
  // Heading east at ~13 m/s (30 mph), 300 m out: 20 s lookahead covers 260 m, reaching the 95 m edge.
  const a = at(270, 430);
  const b = at(270, 300);
  g.update(fix(V, a.lat, a.lon, 0), [fence]);
  const r = g.update(fix(V, b.lat, b.lon, 10_000), [fence]);
  assert.equal(r.events.length, 1);
  assert.equal(r.events[0]!.type, 'approach');
  // (300 m - 95 m edge) / 13 m/s ≈ 15.8 s
  assert.ok(Math.abs(r.events[0]!.etaSeconds! - 16) <= 1, String(r.events[0]!.etaSeconds));
});

test('no approach when heading away', () => {
  const g = new GeofenceTracker({ slopM: 45, leadSeconds: 20 });
  const a = at(270, 300);
  const b = at(270, 430);
  g.update(fix(V, a.lat, a.lon, 0), [fence]);
  assert.equal(g.update(fix(V, b.lat, b.lon, 10_000), [fence]).events.length, 0);
});

test('hysteresis: jitter around the boundary does not chatter', () => {
  const g = new GeofenceTracker({ slopM: 45, exitHysteresisM: 60 });
  const events: string[] = [];
  const dists = [80, 110, 85, 120, 90, 140, 100];
  dists.forEach((d, i) => {
    const p = at(0, d);
    const r = g.update(fix(V, p.lat, p.lon, i * 10_000), [fence]);
    if (r.accepted) events.push(...r.events.map((e) => e.type));
  });
  assert.deepEqual(events, ['enter']);
  const far = at(0, 200);
  const r = g.update(fix(V, far.lat, far.lon, 100_000), [fence]);
  assert.deepEqual(r.events.map((e) => e.type), ['exit']);
});

test('rejects stale and implausible fixes', () => {
  const g = new GeofenceTracker();
  const a = at(0, 1000);
  g.update(fix(V, a.lat, a.lon, 10_000), [fence]);
  assert.deepEqual(g.update(fix(V, a.lat, a.lon, 10_000), [fence]), { accepted: false, reason: 'stale', events: [] });
  const jump = at(180, 5000); // 6 km in 10 s
  assert.deepEqual(g.update(fix(V, jump.lat, jump.lon, 20_000), [fence]), { accepted: false, reason: 'glitch', events: [] });
});

test('does not interpolate across a long gap (car slept)', () => {
  const g = new GeofenceTracker({ maxGapSeconds: 60, leadSeconds: 0 });
  const a = at(270, 500);
  const b = at(90, 500);
  g.update(fix(V, a.lat, a.lon, 0), [fence]);
  assert.equal(g.update(fix(V, b.lat, b.lon, 30 * 60_000), [fence]).events.length, 0);
});

test('uses source-provided speed and heading when available', () => {
  const g = new GeofenceTracker({ leadSeconds: 20 });
  const p = at(270, 300);
  const r = g.update(fix(V, p.lat, p.lon, 0, { speedMps: 15, headingDeg: 90 }), [fence]);
  assert.equal(r.events[0]?.type, 'approach');
});
