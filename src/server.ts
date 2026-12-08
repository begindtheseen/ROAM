import { timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { z } from 'zod';
import type { RoamApp } from './app.ts';
import type { Logger } from './log.ts';
import { SimulatorSource, routeFromTour } from './telemetry/simulator.ts';
import { estimateTourCost, buildTelemetryConfig, type CostRates } from './tesla/telemetry-config.ts';
import { UserError } from './tour-engine.ts';

export interface ServerOptions {
  app: RoamApp;
  logger: Logger;
  adminToken?: string;
  publicKeyPath?: string;
  allowHttpIngest: boolean;
  telemetryIntervalSeconds: number;
  extraFields: string[];
  rates: CostRates;
}

const StartBody = z.object({ vin: z.string().min(3), tourId: z.string() });
const FixBody = z.object({
  vin: z.string().min(3),
  lat: z.number(),
  lon: z.number(),
  ts: z.number().optional(),
  speedMps: z.number().optional(),
  headingDeg: z.number().optional(),
});
const SimBody = z.object({
  vin: z.string().default('SIM00000000000001'),
  tourId: z.string(),
  speedMph: z.number().positive().default(25),
  timeScale: z.number().positive().default(10),
  dwellSeconds: z.number().nonnegative().default(30),
});

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Admin + utility HTTP API.
 *
 * Public:  GET /healthz
 *          GET /.well-known/appspecific/com.tesla.3p.public-key.pem
 * Admin (Authorization: Bearer $ADMIN_TOKEN): everything else.
 */
export function createServer(o: ServerOptions): http.Server {
  const sims = new Map<string, SimulatorSource>();

  const routes: Array<[string, RegExp, (m: RegExpMatchArray, req: IncomingMessage) => Promise<unknown>]> = [
    ['GET', /^\/tours$/, async () =>
      o.app.engine.listTours().map((t) => ({ id: t.id, name: t.name, city: t.city, stops: t.stops.map((s) => s.name) })),
    ],
    ['GET', /^\/tours\/([\w-]+)$/, async (m) => o.app.engine.getTour(m[1]!) ?? notFound()],
    ['GET', /^\/tours\/([\w-]+)\/estimate$/, async (m, req) => {
      const tour = o.app.engine.getTour(m[1]!) ?? notFound();
      const hours = Number(new URL(req.url!, 'http://x').searchParams.get('hours') ?? 2);
      const config = buildTelemetryConfig({
        hostname: 'x', port: 443, caPem: '', intervalSeconds: o.telemetryIntervalSeconds,
        extraFields: o.extraFields, expiresInDays: 1, preferTyped: true,
      });
      return estimateTourCost({ config, tourHours: hours, wakes: 1, navCommands: tour.stops.length, rates: o.rates });
    }],
    ['GET', /^\/sessions$/, async () => o.app.engine.listSessions()],
    ['POST', /^\/sessions$/, async (_m, req) => {
      const { vin, tourId } = StartBody.parse(await json(req));
      return o.app.startTour(vin, tourId);
    }],
    ['GET', /^\/sessions\/(\w+)$/, async (m) => {
      const s = o.app.engine.getSession(m[1]!) ?? notFound();
      return { ...s, distanceToNextStopM: o.app.engine.distanceToNextStop(s) };
    }],
    ['POST', /^\/sessions\/(\w+)\/skip$/, async (m) => o.app.skipStop(m[1]!)],
    ['POST', /^\/sessions\/(\w+)\/stop$/, async (m) => o.app.stopTour(m[1]!)],
    ['POST', /^\/sessions\/(\w+)\/replay$/, async (m) => {
      const r = await o.app.replayLast(m[1]!);
      return { event: r.trigger.kind, delivered: r.result.ok, result: r.result };
    }],
    ['POST', /^\/ingest\/fix$/, async (_m, req) => {
      if (!o.allowHttpIngest) throw new HttpError(403, 'HTTP ingest disabled (set ALLOW_HTTP_INGEST=true)');
      const f = FixBody.parse(await json(req));
      o.app.onFix({ ...f, ts: f.ts ?? Date.now(), source: 'http' });
      return { accepted: true };
    }],
    ['POST', /^\/simulate$/, async (_m, req) => {
      if (!o.allowHttpIngest) throw new HttpError(403, 'Simulation disabled (set ALLOW_HTTP_INGEST=true)');
      const b = SimBody.parse(await json(req));
      const tour = o.app.engine.getTour(b.tourId) ?? notFound();
      await sims.get(b.vin)?.stop();
      const started = await o.app.startTour(b.vin, b.tourId, { simulated: true });
      const sim = new SimulatorSource(
        { vin: b.vin, route: routeFromTour(tour), speedMph: b.speedMph, timeScale: b.timeScale, dwellSeconds: b.dwellSeconds },
        () => sims.delete(b.vin),
      );
      sims.set(b.vin, sim);
      await sim.start(o.app);
      return { simulating: true, ...started };
    }],
  ];

  return http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    try {
      if (req.method === 'GET' && url.pathname === '/healthz') {
        return send(res, 200, { ok: true, activeSessions: o.app.engine.activeSessions().length });
      }
      if (req.method === 'GET' && url.pathname === '/.well-known/appspecific/com.tesla.3p.public-key.pem') {
        if (!o.publicKeyPath) throw new HttpError(404, 'TESLA_PUBLIC_KEY_PATH not set');
        res.writeHead(200, { 'content-type': 'application/x-pem-file' });
        return res.end(await readFile(o.publicKeyPath));
      }

      for (const [method, re, handler] of routes) {
        const m = url.pathname.match(re);
        if (!m || req.method !== method) continue;
        authorize(req, o.adminToken);
        return send(res, 200, await handler(m, req));
      }
      throw new HttpError(404, 'not found');
    } catch (err) {
      const status =
        err instanceof HttpError ? err.status : err instanceof UserError ? 409 : err instanceof z.ZodError ? 400 : 500;
      if (status >= 500) o.logger.error('http.error', { path: url.pathname, error: (err as Error).message });
      const message = err instanceof z.ZodError ? err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') : (err as Error).message;
      return send(res, status, { error: message });
    }
  });
}

function authorize(req: IncomingMessage, token?: string): void {
  if (!token) throw new HttpError(503, 'ADMIN_TOKEN is not configured; admin API disabled');
  const got = Buffer.from(req.headers.authorization?.replace(/^Bearer\s+/i, '') ?? '');
  const want = Buffer.from(token);
  if (got.length !== want.length || !timingSafeEqual(got, want)) throw new HttpError(401, 'unauthorized');
}

async function json(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 64 * 1024) throw new HttpError(413, 'body too large');
    chunks.push(c as Buffer);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid JSON');
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body, null, 2));
}

function notFound(): never {
  throw new HttpError(404, 'not found');
}
