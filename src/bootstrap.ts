import path from 'node:path';
import { RoamApp } from './app.ts';
import type { Config } from './config.ts';
import { GrokWebhookClient } from './grok/webhook.ts';
import type { Logger } from './log.ts';
import { JsonStore } from './store.ts';
import { TeslaFleetClient } from './tesla/fleet-api.ts';
import { DEFAULT_RATES, type CostRates, type TelemetryPlanOptions } from './tesla/telemetry-config.ts';
import { TourEngine, type StoreShape } from './tour-engine.ts';
import { loadTours } from './tours/loader.ts';

export function teslaClient(config: Config, logger: Logger): TeslaFleetClient {
  return new TeslaFleetClient({
    baseUrl: config.TESLA_FLEET_API_BASE,
    proxyUrl: config.TESLA_COMMAND_PROXY_URL,
    tokenUrl: config.TESLA_TOKEN_URL,
    clientId: config.TESLA_CLIENT_ID,
    clientSecret: config.TESLA_CLIENT_SECRET,
    accessToken: config.TESLA_ACCESS_TOKEN,
    refreshToken: config.TESLA_REFRESH_TOKEN,
    tokenFile: path.join(config.DATA_DIR, 'tesla-token.json'),
    logger: logger.child({ component: 'tesla' }),
  });
}

export function telemetryPlan(config: Config): (Omit<TelemetryPlanOptions, 'caPem'> & { caPath: string }) | undefined {
  if (!config.TELEMETRY_HOSTNAME) return undefined;
  return {
    hostname: config.TELEMETRY_HOSTNAME,
    port: config.TELEMETRY_PORT,
    caPath: config.TELEMETRY_CA_PATH,
    intervalSeconds: config.TELEMETRY_INTERVAL_SECONDS,
    extraFields: config.TELEMETRY_EXTRA_FIELDS,
    locationMinimumDeltaM: config.TELEMETRY_LOCATION_MIN_DELTA_M,
    expiresInDays: config.TELEMETRY_EXPIRES_DAYS,
    preferTyped: config.TELEMETRY_PREFER_TYPED,
  };
}

export function costRates(config: Config): CostRates {
  return {
    usdPerSignal: config.TESLA_USD_PER_SIGNAL ?? DEFAULT_RATES.usdPerSignal,
    usdPerWake: config.TESLA_USD_PER_WAKE ?? DEFAULT_RATES.usdPerWake,
    usdPerCommand: config.TESLA_USD_PER_COMMAND ?? DEFAULT_RATES.usdPerCommand,
  };
}

export async function buildApp(
  config: Config,
  logger: Logger,
  opts: { inMemory?: boolean; dryRun?: boolean } = {},
): Promise<RoamApp> {
  const tours = await loadTours(config.TOURS_DIR);
  const store = opts.inMemory
    ? JsonStore.memory<StoreShape>({ sessions: {} })
    : await JsonStore.open<StoreShape>(path.join(config.DATA_DIR, 'sessions.json'), { sessions: {} });

  const engine = new TourEngine(tours, store, {
    geofence: {
      slopM: config.GEOFENCE_SLOP_M,
      exitHysteresisM: config.GEOFENCE_EXIT_HYSTERESIS_M,
      leadSeconds: config.GEOFENCE_LEAD_SECONDS,
    },
    driveByQuietSeconds: config.DRIVEBY_QUIET_SECONDS,
  });

  const webhook = new GrokWebhookClient({
    url: opts.dryRun ? undefined : config.GROK_WEBHOOK_URL,
    secret: opts.dryRun ? undefined : config.GROK_WEBHOOK_SECRET,
    headers: config.GROK_WEBHOOK_AUTHORIZATION ? { authorization: config.GROK_WEBHOOK_AUTHORIZATION } : {},
    logger: logger.child({ component: 'grok' }),
  });

  const tesla = teslaClient(config, logger);
  return new RoamApp({
    engine,
    webhook,
    tesla: opts.dryRun || !tesla.configured ? undefined : tesla,
    logger,
    navFallback: config.NAV_FALLBACK,
    telemetryLifecycle: config.TELEMETRY_LIFECYCLE,
    telemetryPlan: telemetryPlan(config),
    staleSeconds: config.TELEMETRY_STALE_SECONDS,
    autoWake: config.AUTO_WAKE,
    autoWakeMinIntervalSeconds: config.AUTO_WAKE_MIN_INTERVAL_SECONDS,
  });
}
