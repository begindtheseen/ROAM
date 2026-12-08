import assert from 'node:assert/strict';
import { test } from 'node:test';
import { destination } from '../src/geo.ts';
import { austin, engineFor, fix } from './helpers.ts';

const V = '5YJ3E1EA7KF000001';
const stop = (i: number) => austin.stops[i]!;

/** Drive straight at a stop from 600 m out, 10 s samples at ~13 m/s. */
function approachFixes(i: number, fromBearing: number, t0: number) {
  const s = stop(i);
  const out = [];
  for (let k = 0; k <= 5; k++) {
    const p = destination(s, fromBearing, 600 - k * 130);
    out.push(fix(V, p.lat, p.lon, t0 + k * 10_000));
  }
  return out;
}

test('tour.started trigger targets the first stop', async () => {
  const { engine } = engineFor();
  const t = await engine.startTour(V, austin.id);
  assert.equal(t.kind, 'tour.started');
  assert.equal(t.session.nextStopIndex, 0);
  assert.equal(t.session.stops.length, austin.stops.length);
});

test('approaching the target stop fires exactly once and advances', async () => {
  const { engine } = engineFor();
  await engine.startTour(V, austin.id);
  const triggers = [];
  for (const f of approachFixes(0, 0, Date.now())) triggers.push(...(await engine.handleFix(f)));
  assert.equal(triggers.length, 1);
  assert.equal(triggers[0]!.kind, 'stop.arrived');
  assert.equal(triggers[0]!.stopIndex, 0);
  assert.equal(engine.getSession(V)!.nextStopIndex, 1);
  assert.equal(engine.getSession(V)!.stops[0]!.status, 'arrived');
});

test('entering a later stop skips ahead; a mere approach to a later stop does not', async () => {
  const { engine } = engineFor();
  await engine.startTour(V, austin.id);
  const t0 = Date.now();

  // Pass *near* stop 2 (Mount Bonnell) heading toward it but stop short: approach only.
  const s2 = stop(2);
  const a = destination(s2, 0, 600);
  const b = destination(s2, 0, 470);
  await engine.handleFix(fix(V, a.lat, a.lon, t0));
  assert.deepEqual(await engine.handleFix(fix(V, b.lat, b.lon, t0 + 10_000)), []);
  assert.equal(engine.getSession(V)!.nextStopIndex, 0);

  // Actually drive into stop 2.
  const inside = destination(s2, 0, 20);
  const [trig] = await engine.handleFix(fix(V, inside.lat, inside.lon, t0 + 60_000));
  assert.equal(trig?.kind, 'stop.arrived');
  assert.equal(trig?.stopIndex, 2);
  assert.deepEqual(trig?.skippedStopIds, ['texas-capitol', 'treaty-oak']);
  assert.equal(engine.getSession(V)!.nextStopIndex, 3);
});

test('visited stops are disarmed (no retrigger when driving back past)', async () => {
  const { engine } = engineFor();
  await engine.startTour(V, austin.id);
  const t0 = Date.now();
  for (const f of approachFixes(0, 0, t0)) await engine.handleFix(f);
  const again = [];
  for (const f of approachFixes(0, 180, t0 + 600_000)) again.push(...(await engine.handleFix(f)));
  assert.equal(again.filter((t) => t.kind === 'stop.arrived').length, 0);
});

test('drive-bys respect the quiet window after another trigger', async () => {
  const { engine } = engineFor(austin, { driveByQuietSeconds: 75 });
  const session = (await engine.startTour(V, austin.id)).session;
  const bridge = austin.driveBys.find((d) => d.id === 'congress-bridge')!;
  const t0 = session.startedAt;
  // Within 75 s of tour.started: suppressed.
  const p = destination(bridge, 0, 10);
  assert.deepEqual(await engine.handleFix(fix(V, p.lat, p.lon, t0 + 5_000)), []);
  // Leave and come back later: fires.
  const far = destination(bridge, 0, 1500);
  await engine.handleFix(fix(V, far.lat, far.lon, t0 + 200_000));
  const [t] = await engine.handleFix(fix(V, p.lat, p.lon, t0 + 400_000));
  assert.equal(t?.kind, 'driveby.passed');
  assert.equal(t?.driveById, 'congress-bridge');
});

test('final stop completes the session; skipStop routes onward', async () => {
  const { engine } = engineFor();
  await engine.startTour(V, austin.id);
  for (let i = 0; i < austin.stops.length - 1; i++) {
    const t = await engine.skipStop(V);
    assert.equal(t.kind, 'stop.skipped');
  }
  const last = austin.stops.length - 1;
  const p = destination(stop(last), 90, 5);
  const [t] = await engine.handleFix(fix(V, p.lat, p.lon, Date.now() + 1_000_000));
  assert.equal(t?.isFinalStop, true);
  assert.equal(engine.getSession(V)!.status, 'completed');
  await assert.rejects(engine.skipStop(V), /No active tour/);
});

test('fixes without an active tour cause no triggers', async () => {
  const { engine } = engineFor();
  const p = stop(0);
  assert.deepEqual(await engine.handleFix(fix(V, p.lat, p.lon, Date.now())), []);
});
