import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GrokWebhookClient, signWebhook, verifyWebhook } from '../src/grok/webhook.ts';
import { silentLogger } from '../src/log.ts';

const SECRET = 'whsec_' + Buffer.from('roam-test-secret-key-0123456789').toString('base64');

test('matches the Standard Webhooks reference vector', () => {
  // From the Standard Webhooks / Svix reference test suite.
  const sig = signWebhook('whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw', 'msg_p5jXN8AQM9LWM0D4loKWxJek', 1614265330, '{"test": 2432232314}');
  assert.equal(sig, 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=');
});

test('sign/verify round trip; tampering and stale timestamps fail', () => {
  const ts = Math.floor(Date.now() / 1000);
  const body = '{"a":1}';
  const signature = signWebhook(SECRET, 'msg_1', ts, body);
  assert.ok(verifyWebhook(SECRET, { id: 'msg_1', timestamp: String(ts), signature }, body));
  assert.ok(!verifyWebhook(SECRET, { id: 'msg_1', timestamp: String(ts), signature }, '{"a":2}'));
  assert.ok(!verifyWebhook(SECRET, { id: 'msg_1', timestamp: String(ts - 600), signature: signWebhook(SECRET, 'msg_1', ts - 600, body) }, body));
});

type Call = { headers: Record<string, string>; body: string };
function fakeFetch(statuses: number[], calls: Call[]): typeof fetch {
  return (async (_url: string, init: RequestInit) => {
    calls.push({ headers: init.headers as Record<string, string>, body: String(init.body) });
    const status = statuses.shift() ?? 202;
    return new Response(status === 202 ? '' : 'nope', { status });
  }) as unknown as typeof fetch;
}

test('retries 503 then succeeds, re-signing each attempt with the same webhook-id', async () => {
  const calls: Call[] = [];
  const c = new GrokWebhookClient({ url: 'https://grok.example/hook', secret: SECRET, fetch: fakeFetch([503, 429, 202], calls), sleep: async () => {}, logger: silentLogger });
  const r = await c.send({ hello: 'grok' }, 'msg_abc');
  assert.deepEqual(r, { ok: true, status: 202, attempts: 3 });
  assert.equal(calls.length, 3);
  for (const call of calls) {
    assert.equal(call.headers['webhook-id'], 'msg_abc');
    assert.equal(call.headers['content-type'], 'application/json');
    assert.ok(verifyWebhook(SECRET, { id: 'msg_abc', timestamp: call.headers['webhook-timestamp']!, signature: call.headers['webhook-signature']! }, call.body));
  }
});

test('does not retry 401 / 400 / 413', async () => {
  for (const status of [400, 401, 413]) {
    const calls: Call[] = [];
    const c = new GrokWebhookClient({ url: 'https://grok.example/hook', secret: SECRET, fetch: fakeFetch([status], calls), sleep: async () => {}, logger: silentLogger });
    const r = await c.send({});
    assert.equal(r.ok, false);
    assert.equal(calls.length, 1, `status ${status}`);
  }
});

test('dry run when no URL configured', async () => {
  const c = new GrokWebhookClient({ logger: silentLogger });
  assert.deepEqual(await c.send({}), { ok: true, dryRun: true, attempts: 0 });
});

test('refuses a URL without a secret, and oversize payloads', async () => {
  assert.throws(() => new GrokWebhookClient({ url: 'https://x', logger: silentLogger }), /SECRET/);
  const c = new GrokWebhookClient({ url: 'https://x', secret: SECRET, logger: silentLogger, fetch: fakeFetch([], []) });
  const r = await c.send({ big: 'x'.repeat(1024 * 1024) });
  assert.equal(r.ok, false);
});
