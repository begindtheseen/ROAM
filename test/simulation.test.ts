import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateFixes, routeFromTour } from '../src/telemetry/simulator.ts';
import { austin, engineFor, seeded } from './helpers.ts';

/**
 * The headline constraint: 10 s Location samples with ~150 ft (45 m) of
 * error. Drive the whole tour at a range of city speeds and noise seeds;
 * every stop must trigger, in order, exactly once.
 */
for (const speedMph of [10, 25, 35, 45]) {
  test(`every stop triggers in order at ${speedMph} mph with 45 m jitter (20 seeds)`, async () => {
    for (let seed = 1; seed <= 20; seed++) {
      const { engine } = engineFor();
      const vin = `SIM${speedMph}-${seed}`;
      await engine.startTour(vin, austin.id);
      const arrived: number[] = [];
      for (const f of generateFixes({
        vin,
        route: routeFromTour(austin),
        speedMph,
        jitterM: 45,
        dwellSeconds: 30,
        random: seeded(seed * 7919 + speedMph),
        startTs: 1_765_000_000_000,
      })) {
        for (const t of await engine.handleFix(f)) if (t.kind === 'stop.arrived') arrived.push(t.stopIndex!);
      }
      assert.deepEqual(arrived, austin.stops.map((_, i) => i), `speed ${speedMph} seed ${seed}`);
      const s = engine.getSession(vin)!;
      assert.equal(s.status, 'completed');
      assert.ok(s.stops.every((x) => x.status === 'arrived'), `no skipped stops (seed ${seed})`);
    }
  });
}

test('simulator emits one fix per 10 s at the requested speed', () => {
  const fixes = [...generateFixes({ vin: 'X', route: routeFromTour(austin).slice(0, 2), speedMph: 30, jitterM: 0, startTs: 0 })];
  assert.ok(fixes.length > 3);
  for (let i = 1; i < fixes.length; i++) assert.equal(fixes[i]!.ts - fixes[i - 1]!.ts, 10_000);
});
