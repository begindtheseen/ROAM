import { z } from 'zod';

const bool = z
  .string()
  .optional()
  .transform((v) => v === 'true' || v === '1' || v === 'yes');
const optStr = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() !== '' ? v : undefined));
const list = z
  .string()
  .optional()
  .transform((v) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : []));

const EnvSchema = z.object({
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().default(8080),
  ADMIN_TOKEN: optStr,
  DATA_DIR: z.string().default('./data'),
  TOURS_DIR: z.string().default('./tours'),

  // Telemetry intake
  MQTT_URL: optStr,
  MQTT_USERNAME: optStr,
  MQTT_PASSWORD: optStr,
  MQTT_TOPIC_BASE: z.string().default('telemetry'),
  VEHICLE_SPEED_UNIT: z.enum(['mph', 'kph']).default('mph'),
  ALLOW_HTTP_INGEST: bool,

  // Geofencing
  GEOFENCE_SLOP_M: z.coerce.number().default(45),
  GEOFENCE_EXIT_HYSTERESIS_M: z.coerce.number().default(60),
  GEOFENCE_LEAD_SECONDS: z.coerce.number().default(20),
  DRIVEBY_QUIET_SECONDS: z.coerce.number().default(75),
  TELEMETRY_STALE_SECONDS: z.coerce.number().default(45),

  // Grok
  GROK_WEBHOOK_URL: optStr,
  GROK_WEBHOOK_SECRET: optStr,
  GROK_WEBHOOK_AUTHORIZATION: optStr,
  /** off | on_failure | always: push the next stop to the car via Fleet API ourselves. */
  NAV_FALLBACK: z.enum(['off', 'on_failure', 'always']).default('on_failure'),

  // Tesla Fleet API
  TESLA_FLEET_API_BASE: z.string().default('https://fleet-api.prd.na.vn.cloud.tesla.com'),
  TESLA_TOKEN_URL: z.string().default('https://fleet-auth.prd.vn.cloud.tesla.com/oauth2/v3/token'),
  TESLA_COMMAND_PROXY_URL: optStr,
  TESLA_CLIENT_ID: optStr,
  TESLA_CLIENT_SECRET: optStr,
  TESLA_ACCESS_TOKEN: optStr,
  TESLA_REFRESH_TOKEN: optStr,
  TESLA_PUBLIC_KEY_PATH: optStr,
  /** Wake the car automatically when telemetry goes stale mid-tour (wakes are billed). */
  AUTO_WAKE: bool,
  AUTO_WAKE_MIN_INTERVAL_SECONDS: z.coerce.number().default(300),

  // Fleet Telemetry vehicle config
  TELEMETRY_HOSTNAME: optStr,
  TELEMETRY_PORT: z.coerce.number().int().default(443),
  TELEMETRY_CA_PATH: z.string().default('./infra/certs/ca.crt'),
  TELEMETRY_INTERVAL_SECONDS: z.coerce.number().int().min(1).default(10),
  TELEMETRY_EXTRA_FIELDS: list,
  TELEMETRY_LOCATION_MIN_DELTA_M: z.coerce.number().optional(),
  TELEMETRY_EXPIRES_DAYS: z.coerce.number().default(30),
  TELEMETRY_PREFER_TYPED: z
    .string()
    .optional()
    .transform((v) => v !== 'false'),
  /** per_tour: configure streaming at tour start, delete at tour end. persistent: leave it on. */
  TELEMETRY_LIFECYCLE: z.enum(['per_tour', 'persistent']).default('per_tour'),

  // Pricing overrides (USD)
  TESLA_USD_PER_SIGNAL: z.coerce.number().optional(),
  TESLA_USD_PER_WAKE: z.coerce.number().optional(),
  TESLA_USD_PER_COMMAND: z.coerce.number().optional(),
});

export type Config = z.infer<typeof EnvSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${msg}`);
  }
  return parsed.data;
}
