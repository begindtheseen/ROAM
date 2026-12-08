import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RoamApp, type DispatchRecord } from '../src/app.ts';
import { destination } from '../src/geo.ts';
import { GrokWebhookClient } from '../src/grok/webhook.ts';
import { silentLogger } from '../src/log.ts';
import type { TeslaFleetClient } from '../src/tesla/fleet-api.ts';
import { austin, engineFor, fix } from './helpers.ts';

const V = '5YJ3E1EA7KF000777';
const SECRET = 'whsec_' + Buffer.from('k'.repeat(32)).toString('base64');

function fakeTesla(overrides: Partial<Record<string, unknown>> = {}) {
  const calls: string[] = [];
  const t = {
    configured: true,
    canSign: true,
    getTelemetryConfig: async () => { calls.push('getTelemetryConfig'); return overrides.status ?? { synced: true, config: { hostname: 'telemetry.example.com' }, limit_reached: false, key_paired: true }; },
    createTelemetryConfig: async () => { calls.push('createTelemetryConfig'); return overrides.createRes ?? { updated_vehicles: 1 }; },
    deleteTelemetryConfig: async () => { calls.push('deleteTelemetryConfig'); return {}; },
    getVehicle: async () => { calls.push('getVehicle'); return { state: 'online' }; },
    wakeUp: async () => { calls.push('wakeUp'); return { state: 'online' }; },
    navigateToCoordinates: async (_v: string, lat: number, lon: number) => { calls.push(`nav:${lat},${lon}`); return {}; },
  };
  return { tesla: t as unknown as TeslaFleetClient, calls };
}

function makeApp(opts: { status?: number; tesla?: TeslaFleetClient; lifecycle?: 'per_tour' | 'persistent'; navFallback?: 'off' | 'on_failure' | 'always' } = {}) {
  const { engine } = engineFor();
  const webhook = new GrokWebhookClient({
    url: 'https://grok.example/hook',
    secret: SECRET,
    maxAttempts: 1,
    fetch: (async () => new Response('', { status: opts.status ?? 202 })) as unknown as typeof fetch,
    logger: silentLogger,
  });
  const app = new RoamApp({
    engine,
    webhook,
    tesla: opts.tesla,
    logger: silentLogger,
    navFallback: opts.navFallback ?? 'on_failure',
    telemetryLifecycle: opts.lifecycle ?? 'persistent',
    telemetryPlan: { hostname: 'telemetry.example.com', port: 443, caPath: new URL('../package.json', import.meta.url).pathname, intervalSeconds: 10, extraFields: [], expiresInDays: 1, preferTyped: true },
    staleSeconds: 45,
    autoWake: true,
    autoWakeMinIntervalSeconds: 300,
  });
  const records: DispatchRecord[] = [];
  app.onDispatch((r) => records.push(r));
  return { app, records };
}

test('webhook failure triggers direct Tesla navigation fallback', async () => {
  const { tesla, calls } = fakeTesla();
  const { app, records } = makeApp({ status: 401, tesla });
  await app.startTour(V, austin.id);
  await app.idle();
  assert.equal(records[0]?.result.ok, false);
  assert.equal(records[0]?.navFallback, 'sent');
  const s0 = austin.stops[0]!;
  assert.ok(calls.includes(`nav:${s0.lat},${s0.lon}`));
});

test('no fallback when Grok accepted the trigger', async () => {
  const { tesla, calls } = fakeTesla();
  const { app, records } = makeApp({ tesla });
  await app.startTour(V, austin.id);
  await app.idle();
  assert.equal(records[0]?.result.ok, true);
  assert.equal(records[0]?.navFallback, undefined);
  assert.ok(!calls.some((c) => c.startsWith('nav:')));
});

test('5-app limit produces a clear error before the tour starts', async () => {
  const { tesla } = fakeTesla({ status: { limit_reached: true, config: null, key_paired: true } });
  const { app } = makeApp({ tesla });
  await assert.rejects(app.startTour(V, austin.id), /maximum of 5/);
  assert.equal(app.engine.getSession(V), undefined);
});

test('max_configs in skipped_vehicles is reported as the 5-app limit', async () => {
  const { tesla } = fakeTesla({
    status: { limit_reached: false, config: null, key_paired: true },
    createRes: { updated_vehicles: 0, skipped_vehicles: { max_configs: [V], missing_key: [] } },
  });
  const { app } = makeApp({ tesla, lifecycle: 'per_tour' });
  await assert.rejects(app.startTour(V, austin.id), /5 Fleet Telemetry apps/);
});

test('per_tour lifecycle configures on start and deletes when the tour completes', async () => {
  const { tesla, calls } = fakeTesla({ status: { limit_reached: false, config: null, key_paired: true } });
  const { app } = makeApp({ tesla, lifecycle: 'per_tour' });
  await app.startTour(V, austin.id);
  assert.ok(calls.includes('createTelemetryConfig'));
  for (let i = 0; i < austin.stops.length - 1; i++) await app.skipStop(V);
  const last = austin.stops.at(-1)!;
  const p = destination(last, 0, 5);
  app.onFix(fix(V, p.lat, p.lon, Date.now() + 5_000_000));
  await app.idle();
  assert.equal(app.engine.getSession(V)?.status, 'completed');
  assert.ok(calls.includes('deleteTelemetryConfig'));
});

test('stale telemetry is flagged and auto-wake is rate-limited', async () => {
  const { tesla, calls } = fakeTesla();
  const { app } = makeApp({ tesla });
  const { session } = await app.startTour(V, austin.id);
  await app.idle();
  const t0 = session.startedAt;
  await app.checkHealth(t0 + 60_000);
  assert.equal(app.engine.getSession(V)?.telemetry, 'stale');
  await app.checkHealth(t0 + 120_000);
  assert.equal(calls.filter((c) => c === 'wakeUp').length, 1);
  await app.checkHealth(t0 + 60_000 + 301_000);
  assert.equal(calls.filter((c) => c === 'wakeUp').length, 2);
});

test('simulated sessions never touch the real vehicle', async () => {
  const { tesla, calls } = fakeTesla();
  const { app, records } = makeApp({ status: 401, tesla, lifecycle: 'per_tour' });
  const { session } = await app.startTour('SIM0001', austin.id, { simulated: true });
  await app.idle();
  await app.checkHealth(session.startedAt + 600_000);
  await app.stopTour('SIM0001');
  assert.equal(records[0]?.navFallback, undefined);
  assert.deepEqual(calls, []);
});
