import { buildApp, costRates } from './bootstrap.ts';
import { loadConfig } from './config.ts';
import { createLogger } from './log.ts';
import { createServer } from './server.ts';
import { MqttTelemetrySource } from './telemetry/mqtt.ts';
import type { TelemetrySource } from './telemetry/types.ts';

const config = loadConfig();
const logger = createLogger(config.LOG_LEVEL, { svc: 'roam' });
const app = await buildApp(config, logger);

const sources: TelemetrySource[] = [];
if (config.MQTT_URL) {
  sources.push(
    new MqttTelemetrySource({
      url: config.MQTT_URL,
      topicBase: config.MQTT_TOPIC_BASE,
      username: config.MQTT_USERNAME,
      password: config.MQTT_PASSWORD,
      speedUnit: config.VEHICLE_SPEED_UNIT,
      logger: logger.child({ component: 'mqtt' }),
    }),
  );
} else {
  logger.warn('telemetry.no_source', { hint: 'set MQTT_URL to consume fleet-telemetry, or ALLOW_HTTP_INGEST=true to post fixes' });
}
for (const s of sources) await s.start(app);
app.startMonitor();

const server = createServer({
  app,
  logger,
  adminToken: config.ADMIN_TOKEN,
  publicKeyPath: config.TESLA_PUBLIC_KEY_PATH,
  allowHttpIngest: config.ALLOW_HTTP_INGEST,
  telemetryIntervalSeconds: config.TELEMETRY_INTERVAL_SECONDS,
  extraFields: config.TELEMETRY_EXTRA_FIELDS,
  rates: costRates(config),
});
server.listen(config.PORT, config.HOST, () => {
  logger.info('roam.listening', {
    host: config.HOST,
    port: config.PORT,
    tours: app.engine.listTours().map((t) => t.id),
    grok: config.GROK_WEBHOOK_URL ? 'live' : 'dry-run',
    lifecycle: config.TELEMETRY_LIFECYCLE,
  });
});

const shutdown = async (signal: string) => {
  logger.info('roam.shutdown', { signal });
  app.stop();
  server.close();
  await Promise.allSettled(sources.map((s) => s.stop()));
  await app.idle();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
