import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Logger } from '../log.ts';

/**
 * Sends signed webhook deliveries to a Grok Automations webhook trigger.
 *
 * Grok verifies requests with the Standard Webhooks scheme:
 *   signed content = `${webhook-id}.${webhook-timestamp}.${raw body}`
 *   key            = base64-decode(secret without its `whsec_` prefix)
 *   signature      = `v1,` + base64(HMAC-SHA256(key, signed content))
 * Timestamps more than five minutes off are rejected, so every retry is
 * re-signed with a fresh timestamp while keeping the same webhook-id (which
 * lets the receiver de-duplicate).
 *
 * Status handling follows Grok's documented codes: 202 accepted; 400/401/413
 * are permanent; 429 and 503 (and other 5xx / network errors) are retried
 * with exponential backoff, honouring Retry-After when present.
 */

export interface WebhookOptions {
  url?: string;
  secret?: string;
  /** Extra static headers (e.g. an Authorization header if the endpoint needs one). */
  headers?: Record<string, string>;
  maxAttempts?: number;
  timeoutMs?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  logger: Logger;
}

export type DeliveryResult =
  | { ok: true; status: number; attempts: number; dryRun?: false }
  | { ok: true; dryRun: true; attempts: 0 }
  | { ok: false; status?: number; attempts: number; error: string; retryable: boolean };

export const MAX_BODY_BYTES = 1024 * 1024;

export function decodeSecret(secret: string): Buffer {
  const raw = secret.startsWith('whsec_') ? secret.slice('whsec_'.length) : secret;
  const key = Buffer.from(raw, 'base64');
  if (key.length === 0) throw new Error('Webhook signing secret is empty or not base64');
  return key;
}

export function signWebhook(secret: string, id: string, timestamp: number, body: string): string {
  const mac = createHmac('sha256', decodeSecret(secret)).update(`${id}.${timestamp}.${body}`).digest('base64');
  return `v1,${mac}`;
}

/** Verifier, mirroring what the receiver does. Used in tests and the local echo endpoint. */
export function verifyWebhook(
  secret: string,
  headers: { id: string; timestamp: string; signature: string },
  body: string,
  nowSeconds = Math.floor(Date.now() / 1000),
  toleranceSeconds = 300,
): boolean {
  const ts = Number(headers.timestamp);
  if (!Number.isInteger(ts) || Math.abs(nowSeconds - ts) > toleranceSeconds) return false;
  const expected = Buffer.from(signWebhook(secret, headers.id, ts, body).slice(3), 'base64');
  return headers.signature.split(' ').some((sig) => {
    const [version, value] = sig.split(',', 2);
    if (version !== 'v1' || !value) return false;
    const got = Buffer.from(value, 'base64');
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
}

export class GrokWebhookClient {
  private readonly o: Required<Omit<WebhookOptions, 'url' | 'secret'>> & Pick<WebhookOptions, 'url' | 'secret'>;

  constructor(options: WebhookOptions) {
    this.o = {
      headers: {},
      maxAttempts: 5,
      timeoutMs: 10_000,
      baseDelayMs: 1_000,
      maxDelayMs: 20_000,
      fetch: globalThis.fetch,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      ...options,
    };
    if (this.o.url && !this.o.secret) {
      throw new Error('GROK_WEBHOOK_SECRET is required when GROK_WEBHOOK_URL is set');
    }
    if (this.o.secret) decodeSecret(this.o.secret); // fail fast on a malformed secret
  }

  get dryRun(): boolean {
    return !this.o.url;
  }

  async send(payload: unknown, webhookId = `msg_${randomUUID().replaceAll('-', '')}`): Promise<DeliveryResult> {
    const body = JSON.stringify(payload);
    if (Buffer.byteLength(body) > MAX_BODY_BYTES) {
      return { ok: false, attempts: 0, error: 'payload exceeds 1 MiB', retryable: false };
    }
    if (!this.o.url || !this.o.secret) {
      this.o.logger.info('grok.webhook.dry_run', { webhookId, bytes: body.length });
      return { ok: true, dryRun: true, attempts: 0 };
    }

    let last: DeliveryResult = { ok: false, attempts: 0, error: 'not attempted', retryable: true };
    for (let attempt = 1; attempt <= this.o.maxAttempts; attempt++) {
      const timestamp = Math.floor(Date.now() / 1000);
      let retryAfterMs: number | undefined;
      try {
        const res = await this.o.fetch(this.o.url, {
          method: 'POST',
          headers: {
            ...this.o.headers,
            'content-type': 'application/json',
            'webhook-id': webhookId,
            'webhook-timestamp': String(timestamp),
            'webhook-signature': signWebhook(this.o.secret, webhookId, timestamp, body),
          },
          body,
          signal: AbortSignal.timeout(this.o.timeoutMs),
        });
        if (res.ok) {
          this.o.logger.info('grok.webhook.delivered', { webhookId, status: res.status, attempt });
          return { ok: true, status: res.status, attempts: attempt };
        }
        const text = (await res.text().catch(() => '')).slice(0, 500);
        const retryable = res.status === 429 || res.status >= 500;
        retryAfterMs = parseRetryAfter(res.headers.get('retry-after'));
        last = { ok: false, status: res.status, attempts: attempt, error: text || res.statusText, retryable };
        this.o.logger.warn('grok.webhook.rejected', { webhookId, status: res.status, attempt, body: text });
        if (!retryable) return last;
      } catch (err) {
        last = { ok: false, attempts: attempt, error: (err as Error).message, retryable: true };
        this.o.logger.warn('grok.webhook.error', { webhookId, attempt, error: (err as Error).message });
      }
      if (attempt < this.o.maxAttempts) {
        const backoff = Math.min(this.o.maxDelayMs, this.o.baseDelayMs * 2 ** (attempt - 1));
        const jittered = backoff / 2 + Math.random() * (backoff / 2);
        await this.o.sleep(Math.min(this.o.maxDelayMs, retryAfterMs ?? jittered));
      }
    }
    return last;
  }
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const secs = Number(value);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}
