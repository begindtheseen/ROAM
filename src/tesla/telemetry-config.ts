import type { FleetTelemetryConfig, FleetTelemetryFieldConfig } from './fleet-api.ts';

/**
 * Builds the fleet_telemetry_config body and estimates what it costs.
 *
 * Fleet Telemetry is billed per signal delivered, so ROAM streams as little
 * as possible: by default only `Location` every 10 s. Speed and heading are
 * derived from consecutive fixes rather than bought as separate signals;
 * add VehicleSpeed / GpsHeading only if you want them.
 */

export interface TelemetryPlanOptions {
  hostname: string;
  port: number;
  caPem: string;
  intervalSeconds: number;
  extraFields: string[];
  /** Location minimum_delta in metres (fewer signals while parked). Off by default. */
  locationMinimumDeltaM?: number;
  expiresInDays: number;
  preferTyped: boolean;
}

export function buildTelemetryConfig(o: TelemetryPlanOptions, nowMs = Date.now()): FleetTelemetryConfig {
  const location: FleetTelemetryFieldConfig = { interval_seconds: o.intervalSeconds };
  if (o.locationMinimumDeltaM) location.minimum_delta = o.locationMinimumDeltaM;
  const fields: Record<string, FleetTelemetryFieldConfig> = { Location: location };
  for (const f of o.extraFields) fields[f] = { interval_seconds: o.intervalSeconds };
  return {
    hostname: o.hostname,
    port: o.port,
    ca: o.caPem,
    fields,
    exp: Math.floor(nowMs / 1000) + Math.round(o.expiresInDays * 86_400),
    prefer_typed: o.preferTyped,
  };
}

export interface CostRates {
  /** USD per streamed signal. */
  usdPerSignal: number;
  usdPerWake: number;
  usdPerCommand: number;
}

/**
 * Default rates from Tesla's published Fleet API pricing at the time of
 * writing ($1 per 150,000 streaming signals, $1 per 50 wakes, $1 per 1,000
 * commands). Check developer.tesla.com for current pricing and override via
 * env if they've changed.
 */
export const DEFAULT_RATES: CostRates = {
  usdPerSignal: 1 / 150_000,
  usdPerWake: 1 / 50,
  usdPerCommand: 1 / 1_000,
};

export interface CostEstimate {
  fields: string[];
  signalsPerHourPerField: number;
  signalsPerTour: number;
  usdStreaming: number;
  usdWakes: number;
  usdCommands: number;
  usdTotal: number;
  note: string;
}

export function estimateTourCost(opts: {
  config: Pick<FleetTelemetryConfig, 'fields'>;
  tourHours: number;
  wakes?: number;
  navCommands?: number;
  rates?: CostRates;
}): CostEstimate {
  const rates = opts.rates ?? DEFAULT_RATES;
  const fields = Object.keys(opts.config.fields);
  let signals = 0;
  for (const f of Object.values(opts.config.fields)) signals += (3600 / f.interval_seconds) * opts.tourHours;
  const firstInterval = Object.values(opts.config.fields)[0]?.interval_seconds ?? 10;
  const usdStreaming = signals * rates.usdPerSignal;
  const usdWakes = (opts.wakes ?? 1) * rates.usdPerWake;
  const usdCommands = (opts.navCommands ?? 0) * rates.usdPerCommand;
  return {
    fields,
    signalsPerHourPerField: Math.round(3600 / firstInterval),
    signalsPerTour: Math.round(signals),
    usdStreaming: round(usdStreaming),
    usdWakes: round(usdWakes),
    usdCommands: round(usdCommands),
    usdTotal: round(usdStreaming + usdWakes + usdCommands),
    note: 'Upper bound: assumes the car is awake and every field emits at its interval for the whole tour. minimum_delta lowers it while parked.',
  };
}

const round = (n: number) => Math.round(n * 10_000) / 10_000;
