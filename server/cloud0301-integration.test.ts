import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createApp, type AppOptions } from './app.js';

const cdk = '0301-Integration-Key';
const apiKey = 'ak_integration';
const apiSecret = 'sk_integration_private';
const verification = { cdk_code: cdk, valid: true, plan: 'plus', status: 'active', reason_code: 'cdk_active', expires_at: '', message: '' };
const json = (body: unknown, status = 200, headers?: Record<string, string>) => new Response(JSON.stringify(body), { status, headers });

async function start(t: test.TestContext, upstreamFetch: typeof fetch, extra: NodeJS.ProcessEnv = {}, options: Pick<AppOptions, 'timeoutMs'> = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'cloud0301-integration-'));
  const server = createServer(createApp({ env: { JZ_GOOGLE_API_BASE_URL: 'disabled', REDEEMGPT_API_BASE_URL: 'disabled', CLOUD0301_API_BASE_URL: 'https://0301.example/api/open/v1',
    CLOUD0301_API_KEY: apiKey, CLOUD0301_API_SECRET: apiSecret, CLOUD0301_STORE_PATH: join(directory, 'orders.json'), ...extra }, fetch: upstreamFetch, ...options }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { await new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); }); await rm(directory, { recursive: true, force: true }); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}
const post = (url: string, path: string, body: unknown) => fetch(`${url}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

function callbackHeaders(path: string, raw: string, millis = false) {
  const timestamp = String(millis ? Date.now() : Math.floor(Date.now() / 1000));
  const nonce = randomUUID().replaceAll('-', '');
  const canonical = ['POST', path, timestamp, nonce, createHash('sha256').update(raw).digest('hex')].join('\n');
  return { 'Content-Type': 'application/json', 'X-Api-Key': apiKey, 'X-Timestamp': timestamp, 'X-Nonce': nonce,
    'X-Signature': createHmac('sha256', apiSecret).update(canonical).digest('hex') };
}

test('0301.cloud config is explicit, credentials stay server-side and resolver signs a read-only check', async t => {
  const calls: string[] = [];
  const url = await start(t, async (input, init) => {
    const target = new URL(String(input)); calls.push(target.pathname);
    assert.equal(target.origin, 'https://0301.example');
    assert.equal(target.pathname, '/api/open/v1/cdk/verify');
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('X-Api-Key'), apiKey);
    assert.equal(headers.get('X-Api-Secret'), null);
    const canonical = [init?.method, target.pathname, headers.get('X-Timestamp'), headers.get('X-Nonce'),
      createHash('sha256').update(String(init?.body)).digest('hex')].join('\n');
    assert.equal(headers.get('X-Signature'), createHmac('sha256', apiSecret).update(canonical).digest('hex'));
    assert.deepEqual(JSON.parse(String(init?.body)), { cdk_code: cdk });
    return json(verification);
  });
  const configResponse = await fetch(`${url}/api/config`);
  const configRaw = await configResponse.text(); const config = JSON.parse(configRaw);
  assert.equal(config.providers.cloud0301.configured, true); assert.equal(config.configured, true);
  assert.equal(configRaw.includes(apiKey), false); assert.equal(configRaw.includes(apiSecret), false);
  const response = await post(url, '/api/card/resolve', { card_key: cdk, vendor: 'claude' });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.data.provider, 'cloud0301'); assert.equal(result.data.vendor, 'chatgpt');
  assert.equal(result.data.card.cdk_code, cdk); assert.equal(result.data.card.plan, 'plus');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(calls, ['/api/open/v1/cdk/verify']);
});

test('0301.cloud discovery preserves ownership for unavailable keys and rejects missing keys', async t => {
  let state = 'used';
  const url = await start(t, async () => json({ ...verification, valid: false, status: state }));
  for (const status of ['used', 'disabled', 'expired']) {
    state = status;
    const response = await post(url, '/api/card/resolve', { card_key: cdk });
    const payload = await response.json();
    assert.equal(response.status, 200); assert.equal(payload.code, 0); assert.equal(payload.data.provider, 'cloud0301');
    assert.equal(payload.data.card.status, status);
  }
  state = 'not_found';
  const missing = await post(url, '/api/card/resolve', { card_key: cdk });
  assert.equal((await missing.json()).code, 10002);
});

test('cloud discovery preserves multiple confirmed owners and selects one confirmed owner despite another supplier failing', async t => {
  let unavailable = false;
  const url = await start(t, async input => {
    if (new URL(String(input)).host === '0301.example') {
      if (unavailable) return json({ code: 'rate_limited', message: 'wait' }, 429, { 'Retry-After': '17' });
      return json(verification);
    }
    return json({ success: true, msg: 'ready', data: { cdkey: cdk, gift_name: 'ChatGPT Plus', app: 'gpt', service_product: 'gptplus', use_status: 0,
      status_code: 'activation.ready', status_hint: '', account: '', completed_at: '', in_cooldown: false, cooldown_remaining: 0 } });
  }, { REDEEMGPT_API_BASE_URL: 'https://redeem.example' });
  const ambiguous = await post(url, '/api/card/resolve', { card_key: cdk });
  assert.equal(ambiguous.status, 409); assert.equal((await ambiguous.json()).code, 'AMBIGUOUS_PROVIDER');
  unavailable = true;
  const resolved = await post(url, '/api/card/resolve', { card_key: cdk });
  assert.equal(resolved.status, 200); assert.equal(resolved.headers.get('Retry-After'), null);
  const result = await resolved.json();
  assert.equal(result.code, 0); assert.equal(result.data.provider, 'redeemgpt');
});

test('0301.cloud ownership survives default RedeemGPT network, rate-limit, HTML and timeout failures', async t => {
  type Failure = 'network' | 'rate-limit' | 'business-rate-limit' | 'html' | 'timeout' | 'missing';
  let failure: Failure = 'network';
  let cloudRecognized = true;
  const calls: string[] = [];
  const url = await start(t, async (input, init) => {
    const target = new URL(String(input)); calls.push(target.host + target.pathname);
    if (target.host === '0301.example') {
      return json(cloudRecognized ? verification : { ...verification, valid: false, status: 'not_found', reason_code: 'cdk_not_found' });
    }
    assert.equal(target.host, 'redeemgpt.com');
    assert.equal(target.pathname, '/api/check');
    assert.deepEqual(JSON.parse(String(init?.body)), { cdkey: cdk });
    if (failure === 'network') throw new Error('network unavailable');
    if (failure === 'timeout') return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('timeout')), { once: true }));
    if (failure === 'rate-limit') return json({ detail: 'throttled' }, 429, { 'Retry-After': '12' });
    if (failure === 'business-rate-limit') return json({ success: false, code: 'rate_limited', msg: 'wait', data: '' }, 429, { 'Retry-After': '18' });
    if (failure === 'html') return new Response('<html>service unavailable</html>', { status: 503, headers: { 'Retry-After': '25' } });
    return json({ success: false, code: 'cdk.not_found', msg: 'not found', data: '' });
  }, { REDEEMGPT_API_BASE_URL: undefined }, { timeoutMs: 20 });
  const cases = [
    ['network', 502, 'UPSTREAM_UNAVAILABLE', null],
    ['rate-limit', 429, 'UPSTREAM_HTTP_ERROR', '12'],
    ['business-rate-limit', 429, 'rate_limited', '18'],
    ['html', 503, 'UPSTREAM_INVALID_RESPONSE', '25'],
    ['timeout', 504, 'UPSTREAM_TIMEOUT', null],
    ['missing', 200, 10002, null],
  ] as const;
  for (const [next] of cases) {
    failure = next;
    const response = await post(url, '/api/card/resolve', { card_key: cdk });
    assert.equal(response.status, 200, failure);
    const result = await response.json();
    assert.equal(result.code, 0, failure); assert.equal(result.data.provider, 'cloud0301', failure);
    assert.equal(result.data.card.cdk_code, cdk, failure);
    assert.equal(response.headers.get('Retry-After'), null, failure);
  }
  cloudRecognized = false;
  for (const [next, status, code, retryAfter] of cases) {
    failure = next;
    const response = await post(url, '/api/card/resolve', { card_key: cdk });
    assert.equal(response.status, status, failure);
    assert.equal((await response.json()).code, code, failure);
    assert.equal(response.headers.get('Retry-After'), retryAfter, failure);
  }
  assert.equal(calls.length, cases.length * 4);
  assert.ok(calls.every(path => path.endsWith('/cdk/verify') || path.endsWith('/api/check')));
});

test('discovery without a confirmed owner preserves the greatest supplier Retry-After', async t => {
  let detailError = false;
  const url = await start(t, async input => new URL(String(input)).host === '0301.example'
    ? json({ code: 'rate_limited', message: 'wait' }, 429, { 'Retry-After': '30' })
    : json(detailError ? { detail: 'throttled' } : { success: false, code: 'rate_limited', msg: 'wait', data: '' }, 429, { 'Retry-After': '12' }),
  { REDEEMGPT_API_BASE_URL: 'https://redeem.example' });
  for (detailError of [false, true]) {
    const response = await post(url, '/api/card/resolve', { card_key: cdk });
    assert.equal(response.status, 429);
    assert.equal((await response.json()).code, detailError ? 'UPSTREAM_HTTP_ERROR' : 'rate_limited');
    assert.equal(response.headers.get('Retry-After'), '30');
  }
});

test('discovery without a confirmed owner preserves the official 0301.cloud authorization error', async t => {
  const url = await start(t, async input => new URL(String(input)).host === '0301.example'
    ? json({ code: 'invalid_signature', message: 'wrong signature' }, 401)
    : json({ success: false, code: 'cdk.not_found', msg: 'not found', data: '' }),
  { REDEEMGPT_API_BASE_URL: 'https://redeem.example' });
  const response = await post(url, '/api/card/resolve', { card_key: cdk });
  assert.equal(response.status, 401); assert.equal((await response.json()).code, 'invalid_signature');
});

test('0301.cloud resolve, signed creation and owned lookup complete with object or JSON-string session', async t => {
  const sessionObject = { accessToken: 'integration-session-private', user: { id: 'integration-account', email: 'integration@example.com' },
    expires: '2026-11-08T08:00:00Z' };
  for (const session of [sessionObject, JSON.stringify(sessionObject)]) {
    await t.test(typeof session === 'string' ? 'JSON-string session' : 'object session', async t => {
      const calls: string[] = [];
      const nonces = new Set<string>();
      let created: Record<string, unknown> | undefined;
      let writes = 0;
      const url = await start(t, async (input, init) => {
        const target = new URL(String(input));
        if (target.host === 'redeemgpt.com') {
          assert.equal(target.pathname, '/api/check');
          return new Response('<html>unavailable</html>', { status: 503 });
        }
        assert.equal(target.origin, 'https://0301.example');
        assert.equal(target.search, ''); assert.equal(init?.redirect, 'error');
        calls.push(`${init?.method} ${target.pathname}`);
        const raw = init?.method === 'GET' ? '' : String(init?.body);
        const headers = new Headers(init?.headers);
        assert.equal(headers.get('X-Api-Key'), apiKey);
        assert.equal(headers.get('X-Api-Secret'), null);
        const timestamp = headers.get('X-Timestamp');
        assert.match(timestamp!, /^\d{10}$/);
        assert.ok(Math.abs(Date.now() / 1000 - Number(timestamp)) < 5);
        const nonce = headers.get('X-Nonce')!;
        assert.match(nonce, /^[a-f0-9]{32}$/); assert.equal(nonces.has(nonce), false); nonces.add(nonce);
        const canonical = [init?.method, target.pathname, timestamp, nonce, createHash('sha256').update(raw).digest('hex')].join('\n');
        assert.equal(headers.get('X-Signature'), createHmac('sha256', apiSecret).update(canonical).digest('hex'));
        if (target.pathname.endsWith('/cdk/verify')) {
          assert.equal(init?.method, 'POST'); assert.deepEqual(JSON.parse(raw), { cdk_code: cdk });
          return json(verification);
        }
        if (target.pathname === '/api/open/v1/orders') {
          assert.equal(init?.method, 'POST'); writes++;
          const body = JSON.parse(raw);
          assert.deepEqual(Object.keys(body).sort(), ['cdk_code', 'client_order_id', 'session']);
          assert.equal(body.cdk_code, cdk); assert.deepEqual(body.session, session);
          assert.match(body.client_order_id, /^site-[\da-f-]{36}$/);
          created = { order_id: 'TASK-integration', client_order_id: body.client_order_id, plan: 'plus', status: 'processing',
            reason_code: '', message: 'processing', cdk_returned: false, created_at: '2026-10-08T08:00:00Z',
            updated_at: '2026-10-08T08:00:01Z', finished_at: null, progress: [{ step: 'submitted', status: 'done', at: '2026-10-08T08:00:00Z' }] };
          return json({ order: created, duplicate: false });
        }
        assert.equal(init?.method, 'GET'); assert.equal(init?.body, undefined); assert.ok(created);
        assert.ok(target.pathname === '/api/open/v1/orders/TASK-integration'
          || target.pathname === `/api/open/v1/client-orders/${created.client_order_id}`);
        return json({ order: { ...created, status: 'completed', reason_code: 'recharge_succeeded', message: 'completed',
          updated_at: '2026-10-08T08:03:00Z', finished_at: '2026-10-08T08:03:00Z', progress: [{ step: 'done', status: 'done', at: '2026-10-08T08:03:00Z' }] } });
      }, { REDEEMGPT_API_BASE_URL: undefined });
      const resolve = await post(url, '/api/card/resolve', { card_key: cdk });
      assert.equal(resolve.status, 200); assert.equal((await resolve.json()).data.provider, 'cloud0301');
      const order = await post(url, '/api/providers/cloud0301/orders', { cdk_code: cdk, session });
      assert.equal(order.status, 200);
      const accepted = await order.json();
      assert.equal(accepted.duplicate, false); assert.equal(accepted.order.status, 'processing');
      const lookup = await post(url, '/api/providers/cloud0301/orders/lookup', { cdk_code: cdk, order_id: accepted.order.order_id });
      assert.equal(lookup.status, 200);
      const completed = await lookup.json();
      assert.equal(completed.order.status, 'completed'); assert.equal(completed.order.reason_code, 'recharge_succeeded');
      assert.equal(completed.order.client_order_id, accepted.order.client_order_id);
      assert.equal(JSON.stringify(completed).includes(sessionObject.accessToken), false);
      const replay = await post(url, '/api/providers/cloud0301/orders', { cdk_code: cdk, session });
      assert.equal(replay.status, 200);
      const duplicate = await replay.json();
      assert.equal(duplicate.duplicate, true); assert.equal(duplicate.order.order_id, accepted.order.order_id);
      assert.equal(duplicate.order.status, 'completed'); assert.equal(writes, 1);
      assert.deepEqual(calls, ['POST /api/open/v1/cdk/verify', 'POST /api/open/v1/cdk/verify', 'POST /api/open/v1/orders',
        'GET /api/open/v1/orders/TASK-integration', `GET /api/open/v1/client-orders/${accepted.order.client_order_id}`]);
    });
  }
});

test('callback middleware signs exact raw bytes and query string with second or millisecond timestamp', async t => {
  const url = await start(t, async () => { throw new Error('Callbacks must not call upstream'); });
  const raw = '{  "event" : "ping"  }\n';
  const path = '/api/providers/cloud0301/callback?shop=integration';
  for (const millis of [false, true]) {
    const response = await fetch(`${url}${path}`, { method: 'POST', headers: callbackHeaders(path, raw, millis), body: raw });
    assert.ok(response.ok, `callback ${response.status}: ${await response.text()}`);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
  const wrongPath = await fetch(`${url}${path}`, { method: 'POST', headers: callbackHeaders('/api/providers/cloud0301/callback', raw), body: raw });
  assert.equal(wrongPath.status, 401);
  const wrongBody = await fetch(`${url}${path}`, { method: 'POST', headers: callbackHeaders(path, raw), body: JSON.stringify({ event: 'ping' }) });
  assert.equal(wrongBody.status, 401);
});

test('public order lookups and batch cannot read merchant orders without matching CDK ownership', async t => {
  let calls = 0;
  const url = await start(t, async () => { calls += 1; throw new Error('Unowned IDs must not reach the merchant API'); });
  for (const [path, body] of [
    ['/orders/lookup', { cdk_code: cdk, order_id: 'TASK-other' }],
    ['/client-orders/lookup', { cdk_code: cdk, client_order_id: 'other-order' }],
  ] as const) {
    const response = await post(url, `/api/providers/cloud0301${path}`, body);
    assert.ok([400, 403, 404].includes(response.status));
    assert.equal(JSON.stringify(await response.json()).includes(apiSecret), false);
  }
  const unknownBatch = await post(url, '/api/providers/cloud0301/orders/query', { order_ids: ['TASK-other'], cdk_codes: [cdk] });
  assert.equal(unknownBatch.status, 200);
  assert.deepEqual(await unknownBatch.json(), { orders: [], not_found: ['TASK-other'] });
  const arbitrary = await fetch(`${url}/api/providers/cloud0301/orders/TASK-other`, { headers: { 'X-Activation-Key': cdk } });
  assert.ok([403, 404].includes(arbitrary.status));
  assert.equal(calls, 0);
});

test('account refusal before dispatch never returns an unreserved client ID as an original order', async t => {
  let current: Record<string, unknown> | undefined; let writes = 0;
  const url = await start(t, async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/cdk/verify')) return json({ ...verification, cdk_code: JSON.parse(String(init?.body)).cdk_code });
    if (path.endsWith('/orders') && init?.method === 'POST') {
      writes++;
      current = { order_id: 'TASK-account-refusal', client_order_id: JSON.parse(String(init.body)).client_order_id, plan: 'plus', status: 'processing',
        reason_code: '', message: '', cdk_returned: false, created_at: '2026-10-08T08:00:00Z', updated_at: '2026-10-08T08:00:01Z', finished_at: null, progress: [] };
    }
    return json({ order: current, ...(path.endsWith('/orders') ? { duplicate: false } : {}) });
  });
  const session = { accessToken: 'account-refusal-token', user: { id: 'account-refusal' } };
  const first = await post(url, '/api/providers/cloud0301/orders', { cdk_code: cdk, session });
  assert.equal(first.status, 200);
  const second = await post(url, '/api/providers/cloud0301/orders', { cdk_code: 'different-cdk', session });
  assert.equal(second.status, 409);
  const refused = await second.json();
  assert.equal(refused.code, 'ACCOUNT_ORDER_IN_PROGRESS');
  assert.equal(refused.client_order_id, undefined);
  assert.equal(writes, 1);
});
