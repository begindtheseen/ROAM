import assert from 'node:assert/strict';
import { test } from 'node:test';
import { destination } from '../src/geo.ts';
import { buildGrokPayload } from '../src/grok/payload.ts';
import { austin, engineFor, fix } from './helpers.ts';

const V = '5YJ3E1EA7KF000042';

test('tour.started: intro narration, navigate to stop 1, intro music', async () => {
  const { engine } = engineFor();
  const p = buildGrokPayload(await engine.startTour(V, austin.id));
  assert.equal(p.schema, 'roam.tour-trigger.v1');
  assert.deepEqual(p.actions.map((a) => a.type), ['narrate', 'navigate', 'music']);
  assert.equal(p.next_stop?.id, 'texas-capitol');
  assert.equal(p.vehicle.vin_last4, '0042');
  assert.ok(!JSON.stringify(p).includes(V), 'full VIN must not be sent to Grok');
  assert.match(p.message, /no memory of earlier updates/);
});

test('stop.arrived carries current landmark, facts, next address and music', async () => {
  const { engine } = engineFor();
  await engine.startTour(V, austin.id);
  const s = austin.stops[1]!;
  await engine.skipStop(V);
  const inside = destination(s, 0, 10);
  const [t] = await engine.handleFix(fix(V, inside.lat, inside.lon, Date.now() + 100_000));
  const p = buildGrokPayload(t!);
  assert.equal(p.current_landmark?.id, 'treaty-oak');
  assert.equal(p.tour.stop_number, 2);
  assert.deepEqual(p.tour.skipped, ['Texas State Capitol']);
  assert.equal(p.next_stop?.navigate_to.address, austin.stops[2]!.address);
  assert.equal(p.music_cue?.artist, 'Townes Van Zandt');
  for (const f of s.narration.facts) assert.ok(p.message.includes(f));
  assert.ok(p.message.includes(austin.stops[2]!.address));
});

test('drive-by keeps navigation; final stop ends it and adds the finale', async () => {
  const { engine } = engineFor(austin, { driveByQuietSeconds: 0 });
  await engine.startTour(V, austin.id);
  const bridge = austin.driveBys.find((d) => d.id === 'congress-bridge')!;
  const p1 = destination(bridge, 0, 5);
  const [db] = await engine.handleFix(fix(V, p1.lat, p1.lon, Date.now() + 10_000));
  const dbp = buildGrokPayload(db!);
  assert.deepEqual(dbp.actions.map((a) => a.type), ['narrate', 'keep_navigation']);

  for (let i = 0; i < austin.stops.length - 1; i++) await engine.skipStop(V);
  const last = austin.stops.at(-1)!;
  const p2 = destination(last, 0, 5);
  const [fin] = await engine.handleFix(fix(V, p2.lat, p2.lon, Date.now() + 2_000_000));
  const fp = buildGrokPayload(fin!);
  assert.deepEqual(fp.actions.map((a) => a.type), ['narrate', 'narrate', 'end_navigation', 'music']);
  assert.equal(fp.next_stop, null);
  assert.equal(fp.tour.completed, true);
  assert.match(fp.message, /final stop/);
});
