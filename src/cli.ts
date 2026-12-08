import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { buildApp, costRates, teslaClient, telemetryPlan } from './bootstrap.ts';
import { loadConfig } from './config.ts';
import { metersToFeet } from './geo.ts';
import { createLogger } from './log.ts';
import { generateFixes, routeFromTour } from './telemetry/simulator.ts';
import { buildTelemetryConfig, estimateTourCost } from './tesla/telemetry-config.ts';
import { loadTours } from './tours/loader.ts';

const HELP = `ROAM CLI

  tours:validate                     Validate every tour file in TOURS_DIR
  simulate <tourId> [options]        Drive a tour with synthetic 10 s fixes, print what Grok would receive
      --speed <mph>                  Simulated speed (default 25)
      --jitter <m>                   GPS error per fix in metres (default 45 ≈ 150 ft)
      --dwell <s>                    Seconds parked at each stop (default 60)
      --live                         Actually send to GROK_WEBHOOK_URL (default: dry run)
      --messages                     Print the full rendered Grok message for each trigger
  grok:test <tourId>                 Send one signed tour.started payload to GROK_WEBHOOK_URL
  estimate [--hours 2]               Estimated Fleet API cost per tour with the current signal plan
  telemetry:configure <VIN...>       Point the car(s) at your fleet-telemetry server (via tesla-http-proxy)
  telemetry:status <VIN>             Show config, sync state, 5-app limit and recent errors
  telemetry:delete <VIN>             Stop streaming (and billing) for the car
  wake <VIN>                         Wake the car and wait until it is online
`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    speed: { type: 'string' },
    jitter: { type: 'string' },
    dwell: { type: 'string' },
    hours: { type: 'string' },
    live: { type: 'boolean' },
    messages: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
});

const [cmd, ...args] = positionals;
const config = loadConfig();
const logger = createLogger(process.env.LOG_LEVEL ? config.LOG_LEVEL : 'warn', { svc: 'roam-cli' });
const out = (v: unknown) => console.log(typeof v === 'string' ? v : JSON.stringify(v, null, 2));

function need(arg: string | undefined, what: string): string {
  if (!arg) {
    console.error(`Missing ${what}.\n\n${HELP}`);
    process.exit(2);
  }
  return arg;
}

switch (cmd) {
  case 'tours:validate': {
    const tours = await loadTours(config.TOURS_DIR);
    for (const t of tours.values()) out(`✓ ${t.id}: ${t.stops.length} stops, ${t.driveBys.length} drive-bys`);
    break;
  }

  case 'simulate': {
    const tourId = need(args[0], 'tourId');
    const app = await buildApp(config, logger, { inMemory: true, dryRun: !values.live });
    const tour = app.engine.getTour(tourId);
    if (!tour) throw new Error(`Unknown tour ${tourId}`);
    const vin = 'SIM00000000000001';
    let n = 0;
    app.onDispatch((r) => {
      const p = r.payload;
      const fix = r.trigger.session.lastFix;
      const where = fix ? `@ ${fix.lat.toFixed(5)},${fix.lon.toFixed(5)}` : '';
      out(`\n#${++n} ${p.event}  ${p.current_landmark?.name ?? ''} ${where}`);
      if (p.vehicle.detection) out(`   detected by: ${p.vehicle.detection}${p.vehicle.eta_seconds !== null ? ` (eta ${p.vehicle.eta_seconds}s)` : ''}`);
      out(`   next: ${p.next_stop ? `${p.next_stop.name} — ${p.next_stop.navigate_to.address}` : '(tour complete)'}`);
      if (p.music_cue) out(`   music: ${p.music_cue.title ?? p.music_cue.query} ${p.music_cue.artist ? `— ${p.music_cue.artist}` : ''}`);
      out(`   webhook: ${r.result.ok ? (r.result.dryRun ? 'dry-run' : `delivered (${r.result.status})`) : `FAILED ${r.result.error}`}`);
      if (values.messages) out('\n' + p.message.replace(/^/gm, '   │ '));
    });
    const jitter = Number(values.jitter ?? 45);
    out(`Simulating "${tour.name}" at ${values.speed ?? 25} mph, 10 s samples, ±${Math.round(metersToFeet(jitter))} ft GPS error`);
    await app.startTour(vin, tourId, { simulated: true });
    let fixes = 0;
    for (const fix of generateFixes({
      vin,
      route: routeFromTour(tour),
      speedMph: Number(values.speed ?? 25),
      jitterM: jitter,
      dwellSeconds: Number(values.dwell ?? 60),
    })) {
      app.onFix(fix);
      fixes++;
    }
    await app.idle();
    const s = app.engine.getSession(vin)!;
    out(`\n${fixes} fixes → session ${s.status}; stops: ${s.stops.map((x) => `${x.id}=${x.status}`).join(', ')}`);
    out(`drive-bys narrated: ${s.driveBysPlayed.join(', ') || 'none'}`);
    break;
  }

  case 'grok:test': {
    const tourId = need(args[0], 'tourId');
    if (!config.GROK_WEBHOOK_URL) throw new Error('Set GROK_WEBHOOK_URL and GROK_WEBHOOK_SECRET first');
    const app = await buildApp({ ...config, NAV_FALLBACK: 'off' }, logger, { inMemory: true });
    app.onDispatch((r) => out({ event: r.payload.event, result: r.result }));
    await app.startTour('TEST0000000000000', tourId);
    await app.idle();
    break;
  }

  case 'estimate': {
    const plan = buildTelemetryConfig({
      hostname: 'example',
      port: 443,
      caPem: '',
      intervalSeconds: config.TELEMETRY_INTERVAL_SECONDS,
      extraFields: config.TELEMETRY_EXTRA_FIELDS,
      expiresInDays: 1,
      preferTyped: true,
    });
    out(estimateTourCost({ config: plan, tourHours: Number(values.hours ?? 2), wakes: 1, navCommands: 0, rates: costRates(config) }));
    break;
  }

  case 'telemetry:configure': {
    if (!args.length) need(undefined, 'VIN');
    const plan = telemetryPlan(config);
    if (!plan) throw new Error('Set TELEMETRY_HOSTNAME (the public DNS name of your fleet-telemetry server)');
    const tesla = teslaClient(config, logger);
    const body = buildTelemetryConfig({ ...plan, caPem: await readFile(plan.caPath, 'utf8') });
    out({ request: { vins: args, config: { ...body, ca: `<${body.ca.length} bytes>` } } });
    out(await tesla.createTelemetryConfig(args, body));
    out('The car applies the config the next time it is awake and online. Check with telemetry:status.');
    break;
  }

  case 'telemetry:status': {
    const vin = need(args[0], 'VIN');
    const tesla = teslaClient(config, logger);
    const status = await tesla.getTelemetryConfig(vin);
    out({ ...status, config: status.config ? { ...status.config, ca: status.config.ca ? '<redacted>' : undefined } : null });
    if (status.limit_reached) out('⚠ limit_reached: this car already has the maximum number (5) of streaming apps.');
    if (status.key_paired === false) out('⚠ virtual key not paired with this car.');
    out({ errors: await tesla.getTelemetryErrors(vin).catch((e: Error) => e.message) });
    break;
  }

  case 'telemetry:delete': {
    const vin = need(args[0], 'VIN');
    out(await teslaClient(config, logger).deleteTelemetryConfig(vin));
    break;
  }

  case 'wake': {
    const vin = need(args[0], 'VIN');
    out({ online: await teslaClient(config, logger).wakeAndWait(vin) });
    break;
  }

  default:
    out(HELP);
    if (cmd && !values.help) process.exit(2);
}
