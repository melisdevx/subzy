import assert from 'node:assert/strict';
import test from 'node:test';
import { PartnerClient } from './partnerClient.js';

const config = {
  origin: 'https://supplier.example:8443/',
  apiKey: 'test-api-key',
  apiSecret: 'test-api-secret',
};
const prefix = 'https://supplier.example:8443/api/v1/partner';
const idempotencyKey = 'test-request-key-01';

test('requires a bare HTTPS origin and both credentials before fetching', async t => {
  const upstreamFetch = t.mock.fn<typeof fetch>(async () => Response.json({ ok: true }));

  for (const origin of [
    undefined,
    'http://supplier.example',
    '//supplier.example',
    'https://user:pass@supplier.example',
    'https://supplier.example/api/v1/partner',
    'https://supplier.example?x=1',
    'https://supplier.example#fragment',
    'https://supplier.example:65536',
  ]) {
    const client = new PartnerClient({ ...config, origin, upstreamFetch });
    assert.equal(client.configured, false, String(origin));
    await assert.rejects(client.call('/ping'), { message: 'Partner API is not configured' });
  }

  for (const credentials of [{ apiKey: '' }, { apiSecret: undefined }, { apiSecret: 'bad\r\nvalue' }]) {
    const client = new PartnerClient({ ...config, ...credentials, upstreamFetch });
    assert.equal(client.configured, false);
    await assert.rejects(client.call('/ping'), { message: 'Partner API is not configured' });
  }
  assert.equal(upstreamFetch.mock.callCount(), 0);
});

test('sends supplier headers on JSON POST and GET without carrying POST headers into GET', async t => {
  const upstreamFetch = t.mock.fn<typeof fetch>(async () => Response.json({ ok: true }));
  const client = new PartnerClient({ ...config, upstreamFetch });
  const body = { cdk_code: 'test-code' };
  assert.equal(client.configured, true);

  await client.call('/activations', { body, key: idempotencyKey });
  await client.call('/api/v1/partner/activations?cursor=test%2Bcursor');

  assert.equal(upstreamFetch.mock.callCount(), 2);
  const [[postUrl, post], [getUrl, get]] = upstreamFetch.mock.calls.map(call => call.arguments);
  assert.equal(postUrl, prefix + '/activations');
  assert.equal(post?.method, 'POST');
  assert.equal(post?.body, JSON.stringify(body));
  assert.equal(getUrl, prefix + '/activations?cursor=test%2Bcursor');
  assert.equal(get?.method, 'GET');
  assert.equal(get?.body, undefined);

  for (const init of [post, get]) {
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('X-API-Key'), config.apiKey);
    assert.equal(headers.get('X-API-Secret'), config.apiSecret);
    assert.equal(headers.get('Accept'), 'application/json');
    assert.equal(init?.redirect, 'error');
    assert.equal(init?.cache, 'no-store');
  }

  const postHeaders = new Headers(post?.headers);
  assert.equal(postHeaders.get('Content-Type'), 'application/json');
  assert.equal(postHeaders.get('Idempotency-Key'), idempotencyKey);
  const getHeaders = new Headers(get?.headers);
  assert.equal(getHeaders.get('Content-Type'), null);
  assert.equal(getHeaders.get('Idempotency-Key'), null);
});

test('returns HTTP failure envelopes and normalized Retry-After after one fetch', async t => {
  const now = Date.UTC(2025, 0, 1);
  t.mock.method(Date, 'now', () => now);

  for (const [status, retryHeader, retryAfter] of [
    [429, '17', '17'],
    [503, new Date(now + 6000).toUTCString(), '6'],
    [503, new Date(now - 1000).toUTCString(), '0'],
    [503, '-1', null],
    [503, null, null],
  ] as const) {
    const payload = { code: status === 429 ? 'rate_limited' : 'service_unavailable' };
    const upstreamFetch = t.mock.fn<typeof fetch>(async () => Response.json(payload, {
      status,
      headers: retryHeader === null ? undefined : { 'Retry-After': retryHeader },
    }));
    const client = new PartnerClient({ ...config, upstreamFetch });
    assert.deepEqual(await client.call('/ping'), { status, payload, retryAfter });
    assert.equal(upstreamFetch.mock.callCount(), 1);
  }
});

test('rejects redirects, malformed JSON, non-object JSON, and oversized bodies', async t => {
  for (const [response, message] of [
    [new Response(null, { status: 302, headers: { Location: 'https://redirect.example/' } }), 'Unexpected partner response'],
    [new Response('<html>unexpected success body</html>', { status: 200 }), 'Invalid partner response JSON'],
    [Response.json(null), 'Invalid partner response JSON'],
    [Response.json([]), 'Invalid partner response JSON'],
    [Response.json({ value: 'x'.repeat(1024 * 1024) }), 'Invalid partner response JSON'],
  ] as const) {
    const upstreamFetch = t.mock.fn<typeof fetch>(async () => response);
    const client = new PartnerClient({ ...config, upstreamFetch });
    await assert.rejects(client.call('/ping'), { message });
    assert.equal(upstreamFetch.mock.callCount(), 1);
  }
});

test('reports transport errors without exposing fetch details or replaying a write', async t => {
  const upstreamFetch = t.mock.fn<typeof fetch>(async () => {
    throw new Error(`fetch rejected request signed with ${config.apiSecret}`);
  });
  const client = new PartnerClient({ ...config, upstreamFetch });
  await assert.rejects(client.call('/activations', { body: {}, key: idempotencyKey }), {
    message: 'Partner request failed',
  });
  assert.equal(upstreamFetch.mock.callCount(), 1);
});

test('times out and aborts an unresponsive fetch', async t => {
  const upstreamFetch = t.mock.fn<typeof fetch>(() => new Promise<Response>(() => {}));
  const client = new PartnerClient({ ...config, upstreamFetch });
  await assert.rejects(client.call('/ping', { timeout: 10 }), { message: 'Partner request timed out' });
  assert.equal(upstreamFetch.mock.callCount(), 1);
  assert.equal(upstreamFetch.mock.calls[0].arguments[1]?.signal?.aborted, true);
});

test('shutdown aborts a pending fetch and prevents new requests', async t => {
  const upstreamFetch = t.mock.fn<typeof fetch>(() => new Promise<Response>(() => {}));
  const shutdown = new AbortController();
  const client = new PartnerClient({ ...config, upstreamFetch, shutdownSignal: shutdown.signal });

  const pending = client.call('/ping');
  shutdown.abort();
  await assert.rejects(pending, { message: 'Partner request cancelled' });
  assert.equal(upstreamFetch.mock.calls[0].arguments[1]?.signal?.aborted, true);
  await assert.rejects(client.call('/ping'), { message: 'Partner request cancelled' });
  assert.equal(upstreamFetch.mock.callCount(), 1);
});

test('preserves the retry deadline when the gateway error body is not JSON', async () => {
  const client = new PartnerClient({ ...config, upstreamFetch: async () =>
    new Response('<html>gateway unavailable</html>', { status: 503, headers: { 'Retry-After': '12' } }) });
  assert.deepEqual(await client.call('/ping'), { status: 503, payload: {}, retryAfter: '12' });
});
