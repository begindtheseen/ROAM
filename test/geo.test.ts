import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bearing, destination, haversine, segmentProximity } from '../src/geo.ts';

const capitol = { lat: 30.27472, lon: -97.74035 };

test('haversine: one degree of latitude ≈ 111 km', () => {
  const d = haversine({ lat: 30, lon: -97 }, { lat: 31, lon: -97 });
  assert.ok(Math.abs(d - 111_195) < 100, String(d));
});

test('destination and bearing are inverse', () => {
  const p = destination(capitol, 37, 1500);
  assert.ok(Math.abs(haversine(capitol, p) - 1500) < 0.5);
  assert.ok(Math.abs(bearing(capitol, p) - 37) < 0.1);
});

test('segmentProximity finds closest approach inside the segment', () => {
  const a = destination(capitol, 270, 500); // 500 m west
  const b = destination(capitol, 90, 500); // 500 m east
  const shifted = destination(capitol, 0, 40); // 40 m north of the line
  const r = segmentProximity(shifted, a, b);
  assert.ok(Math.abs(r.distanceM - 40) < 1, String(r.distanceM));
  assert.ok(Math.abs(r.t - 0.5) < 0.01);
});

test('segmentProximity clamps to endpoints', () => {
  const a = destination(capitol, 90, 100);
  const b = destination(capitol, 90, 300);
  const r = segmentProximity(capitol, a, b);
  assert.equal(r.t, 0);
  assert.ok(Math.abs(r.distanceM - 100) < 1);
});

test('segmentCircleEntry: entry point along a path through the centre', async () => {
  const { segmentCircleEntry } = await import('../src/geo.ts');
  const a = destination(capitol, 270, 300);
  const b = destination(capitol, 90, 300);
  const t = segmentCircleEntry(capitol, a, b, 100)!;
  assert.ok(Math.abs(t - 200 / 600) < 0.001, String(t));
  assert.equal(segmentCircleEntry(capitol, a, destination(capitol, 270, 150), 100), undefined);
  assert.equal(segmentCircleEntry(capitol, destination(capitol, 0, 50), b, 100), 0);
});
