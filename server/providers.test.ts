import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { createApp, type AppOptions } from './app.js';

const key = '550e8400-e29b-41d4-a716-446655440000';
const opaqueKey = 'Case-sensitive--Complete-Key';
const sessionKey = 'sk-ant-sid-private-session';
const requestId = '0123456789abcdef0123456789abcdef';
const rainbowCard = { status_text: '可用', available: true, plan: 'Pro', task_id: null };
const redeemCard = {
  cdkey: opaqueKey, gift_name: '1MONTH GPT PRO 20X', service_product: 'gpt20x', app: 'gpt',
  use_status: 0, status_code: 'activation.ready', status_hint: '待提交', account: '', completed_at: '',
  in_cooldown: false, cooldown_remaining: 0,
};
const ready = { success: true, code: 'activation.ready', msg: '待提交', data: redeemCard };
const missing = { success: false, code: 'cdk.not_found', msg: 'CDKEY 不存在', data: '' };

async function start(options: AppOptions = {}) {
  const server = createServer(createApp(options));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Test server address unavailable');
  return { server, url: `http://127.0.0.1:${address.port}` };
}

function stop(server: Server) {
  return new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}

function json(payload: unknown, status = 200, trace = false) {
  return new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json', ...(trace ? { 'X-Request-ID': requestId } : {}) } });
}

async function post(url: string, path: string, body: object) {
  return fetch(`${url}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

const providerPath = (path: string) => `/api/providers/redeemgpt/${path}`;

test('Redeem responses cannot attribute a different opaque key to a check or activation', async (t) => {
  const { server, url } = await start({ env: { JZ_GOOGLE_API_BASE_URL: 'disabled', REDEEMGPT_API_BASE_URL: 'https://redeem.example' }, fetch: async input => {
    const activate = String(input).endsWith('/activate');
    return json({ ...ready, code: activate ? 'activation.completed' : 'activation.ready', data: { ...redeemCard,
      cdkey: opaqueKey.toUpperCase(), use_status: activate ? 1 : 0, status_code: activate ? 'activation.completed' : 'activation.ready' } });
  } });
  t.after(() => stop(server));
  for (const operation of ['check', 'activate']) {
    const response = await post(url, providerPath(operation), { cdkey: opaqueKey, ...(operation === 'activate' ? { uid: key } : {}) });
    assert.equal(response.status, 502);
    const error = await response.json();
    assert.equal(error.code, 'UPSTREAM_INVALID_RESPONSE');
    assert.equal(error.uncertain, operation === 'activate' ? true : undefined);
  }
});

test('new public provider is enabled by default, can be disabled, and exposes no private configuration', async (t) => {
  const enabled = await start({ env: { JZ_GOOGLE_API_BASE_URL: 'disabled', REDEEMGPT_SECRET: 'private', REDEEMGPT_API_BASE_URL: 'https://private.example' } });
  const defaults = await start({ env: { JZ_GOOGLE_API_BASE_URL: 'disabled',} });
  const disabled = await start({ env: { JZ_GOOGLE_API_BASE_URL: 'disabled', REDEEMGPT_API_BASE_URL: 'disabled' } });
  t.after(async () => { await stop(enabled.server); await stop(defaults.server); await stop(disabled.server); });
  for (const app of [enabled, defaults]) {
    const config = await (await fetch(`${app.url}/api/config`)).json();
    assert.equal(config.configured, true);
    assert.deepEqual(config.providers, { rainbow: { configured: false }, redeemgpt: { configured: true }, exchange: { configured: false, batchConfigured: false }, cloud0301: { configured: false }, jzgoogle: { configured: false } });
    assert.equal(JSON.stringify(config).includes('private'), false);
  }
  const config = await (await fetch(`${disabled.url}/api/config`)).json();
  assert.equal(config.configured, false);
  const response = await post(disabled.url, providerPath('check'), { cdkey: opaqueKey });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, 'NOT_CONFIGURED');
});

test('all documented new operations preserve bodies and envelopes; service status translates to upstream GET', async (t) => {
  const fixtures: Record<string, { body: object; response: object }> = {
    check: { body: { cdkey: opaqueKey }, response: ready },
    activate: { body: { cdkey: opaqueKey, session_info: { account: { id: key }, accessToken: 'private-token' }, force: 0 }, response: {
      success: true, code: 'activation.completed', msg: '充值成功', data: { ...redeemCard, use_status: 1, status_code: 'activation.completed', account: 'user@example.com', completed_at: '2026-10-03T12:00:00Z' },
    } },
    service_status: { body: { product: 'gpt20x' }, response: { success: true, msg: 'success', data: { product: 'gpt20x', level: 'unstable' } } },
    claude_refresh: { body: { cdkey: opaqueKey, session_info: sessionKey }, response: { success: true, code: 'rebind.success', msg: 'success', data: { cdkey: opaqueKey, uid: key, replayed: true, replayed_at: 1788840000, status_code: 'rebind.success' } } },
    'refresh-subscription': { body: { session_info: 'raw-private-access-token' }, response: { success: true, msg: 'success', data: { verify_result: [true, ['plus', '2026-11-03T12:00:00Z', key]], user_id: key } } },
  };
  const seen: { path: string; method: string; body: unknown; version: string | undefined }[] = [];
  const upstreamFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const operation = url.pathname.slice('/api/'.length);
    seen.push({ path: url.pathname + url.search, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : null,
      version: (init?.headers as Record<string, string>)['X-Client-Version'] });
    assert.equal(url.origin, 'https://new-provider.example');
    assert.equal(init?.redirect, 'error');
    return json(fixtures[operation]!.response, 200, true);
  };
  const { server, url } = await start({ env: { JZ_GOOGLE_API_BASE_URL: 'disabled', API_BASE_URL: 'https://old-provider.example', REDEEMGPT_API_BASE_URL: 'https://new-provider.example', CLIENT_VERSION: '1.0.0.0' }, fetch: upstreamFetch });
  t.after(() => stop(server));
  for (const [operation, fixture] of Object.entries(fixtures)) {
    const response = await post(url, providerPath(operation), fixture.body);
    assert.equal(response.status, 200, operation);
    assert.deepEqual(await response.json(), fixture.response, operation);
    assert.equal(response.headers.get('x-request-id'), requestId);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
  assert.equal(seen.length, 5);
  for (const call of seen) {
    assert.equal(call.version, undefined);
    if (call.path.startsWith('/api/service_status')) {
      assert.equal(call.path, '/api/service_status?product=gpt20x');
      assert.equal(call.method, 'GET');
      assert.equal(call.body, null);
    } else {
      assert.equal(call.method, 'POST');
      assert.deepEqual(call.body, fixtures[call.path.slice('/api/'.length)]!.body);
    }
  }
});

test('opaque keys preserve case and hyphens and only use the supplier able to accept their format', async (t) => {
  const seen: { url: string; body: unknown }[] = [];
  const { server, url } = await start({ env: { JZ_GOOGLE_API_BASE_URL: 'disabled', API_BASE_URL: 'https://rainbow.example', REDEEMGPT_API_BASE_URL: 'https://redeem.example' }, fetch: async (input, init) => {
    seen.push({ url: String(input), body: JSON.parse(String(init?.body)) });
    return json({ ...ready, data: { ...redeemCard, app: 'claude_s', gift_name: 'Claude Max 5x', service_product: 'claude5x' } }, 200, true);
  } });
  t.after(() => stop(server));
  const response = await post(url, '/api/card/resolve', { card_key: opaqueKey, vendor: 'claude' });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { code: 0, msg: 'success', data: { provider: 'redeemgpt', vendor: 'claude', card: { ...redeemCard, app: 'claude_s', gift_name: 'Claude Max 5x', service_product: 'claude5x' } } });
  assert.equal(response.headers.get('x-request-id'), requestId);
  assert.deepEqual(seen, [{ url: 'https://redeem.example/api/check', body: { cdkey: opaqueKey } }]);
});

test('UUID keys are checked read-only with both suppliers, preserving supplier-specific key handling', async (t) => {
  let selected: 'rainbow' | 'redeemgpt' = 'rainbow';
  const seen: { host: string; body: unknown }[] = [];
  const { server, url } = await start({ env: { JZ_GOOGLE_API_BASE_URL: 'disabled', API_BASE_URL: 'https://rainbow.example', REDEEMGPT_API_BASE_URL: 'https://redeem.example' }, fetch: async (input, init) => {
    const upstream = new URL(String(input));
    seen.push({ host: upstream.host, body: JSON.parse(String(init?.body)) });
    assert.ok(['/api/check', '/api/card/check'].includes(upstream.pathname));
    return upstream.host === 'rainbow.example' ? json(selected === 'rainbow' ? { code: 0, msg: 'success', data: rainbowCard } : { code: 10002, msg: 'invalid', data: null })
      : json(selected === 'redeemgpt' ? { ...ready, data: { ...redeemCard, cdkey: key } } : missing);
  } });
  t.after(() => stop(server));
  for (const provider of ['rainbow', 'redeemgpt'] as const) {
    selected = provider;
    const response = await post(url, '/api/card/resolve', { card_key: key, vendor: 'claude' });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.data.provider, provider);
    assert.equal(result.data.vendor, provider === 'rainbow' ? 'claude' : 'chatgpt');
  }
  assert.equal(seen.length, 4);
  assert.deepEqual(seen.find((item) => item.host === 'rainbow.example')!.body, { card_key: key.toUpperCase(), vendor: 'claude' });
  assert.deepEqual(seen.find((item) => item.host === 'redeem.example')!.body, { cdkey: key });
});

test('discovery selects one confirmed supplier despite unrelated errors and keeps ambiguous or unconfirmed results', async (t) => {
  let scenario: 'ambiguous' | 'unavailable' | 'verification-required' | 'wrong-platform' | 'missing' = 'ambiguous';
  let calls = 0;
  const { server, url } = await start({ env: { JZ_GOOGLE_API_BASE_URL: 'disabled', API_BASE_URL: 'https://rainbow.example', REDEEMGPT_API_BASE_URL: 'https://redeem.example' }, fetch: async (input) => {
    calls += 1;
    const upstream = new URL(String(input));
    assert.ok(['/api/check', '/api/card/check'].includes(upstream.pathname));
    if (upstream.host === 'redeem.example') {
      if (scenario === 'unavailable') throw new Error('network');
      return json(scenario === 'missing' || scenario === 'wrong-platform' ? missing : { ...ready, data: { ...redeemCard, cdkey: key } });
    }
    return json(scenario === 'verification-required' ? { code: 10001, msg: 'verification required', data: null }
      : scenario === 'wrong-platform' ? { code: 10004, msg: 'wrong platform', data: null }
        : scenario === 'missing' ? { code: 10002, msg: 'not found', data: null } : { code: 0, msg: 'success', data: rainbowCard });
  } });
  t.after(() => stop(server));
  for (const [next, expectedStatus, expectedCode] of [
    ['ambiguous', 409, 'AMBIGUOUS_PROVIDER'], ['unavailable', 200, 0], ['verification-required', 200, 0],
    ['wrong-platform', 200, 10004], ['missing', 200, 10002],
  ] as const) {
    scenario = next;
    const response = await post(url, '/api/card/resolve', { card_key: key, vendor: 'claude' });
    assert.equal(response.status, expectedStatus);
    const result = await response.json();
    assert.equal(result.code, expectedCode);
    if (next === 'unavailable') assert.equal(result.data.provider, 'rainbow');
    if (next === 'verification-required') assert.equal(result.data.provider, 'redeemgpt');
  }
  assert.equal(calls, 10);
});

test('legacy existing tasks and unavailable keys retain their state through discovery; recovery stays supplier-specific', async (t) => {
  const taskId = '0f8a6d64-1d4a-4a53-9cc7-1d3a728d26fd';
  let current = { ...rainbowCard, available: false, task_id: taskId as string | null };
  const calls: string[] = [];
  const { server, url } = await start({ env: { JZ_GOOGLE_API_BASE_URL: 'disabled', API_BASE_URL: 'https://rainbow.example' }, fetch: async (input) => {
    const upstream = new URL(String(input));
    calls.push(upstream.origin + upstream.pathname);
    return json(upstream.origin === 'https://rainbow.example' ? { code: 0, msg: 'success', data: current } : missing);
  } });
  t.after(() => stop(server));
  const resolved = await post(url, '/api/card/resolve', { card_key: key, vendor: 'claude' });
  assert.deepEqual((await resolved.json()).data, { provider: 'rainbow', vendor: 'claude', card: current });
  const previousCalls = calls.length;
  const recovery = await post(url, '/api/card/check', { card_key: key.toUpperCase(), vendor: 'claude' });
  assert.deepEqual((await recovery.json()).data, current);
  assert.deepEqual(calls.slice(previousCalls), ['https://rainbow.example/api/card/check']);
  current = { ...current, task_id: null };
  const disabled = await post(url, '/api/card/resolve', { card_key: key, vendor: 'claude' });
  assert.deepEqual((await disabled.json()).data.card, current);
});

test('processing, cooldown with unknown remaining time, account age and rebind details remain business results', async (t) => {
  const results = [
    { success: true, code: 'activation.cooldown', msg: 'paused', data: { ...redeemCard, status_code: 'activation.cooldown', in_cooldown: true, cooldown_remaining: 0 } },
    { success: false, code: 'activation.processing', msg: 'processing', data: { ...redeemCard, status_code: 'activation.processing', use_status: -1, completed_at: '2026-10-03T12:00:00Z' } },
    { success: false, code: 'activation.cooldown', msg: 'paused', data: { status_code: 'activation.cooldown', in_cooldown: true, cooldown_remaining: 125 } },
    { success: false, code: 'account.too_new', msg: 'too new', data: { uid: key, created_at: '2026-09-22T03:19:47+00:00', minimum_age_days: 30, eligible_at: '2026-10-22T03:19:47+00:00', status_code: 'account.too_new' } },
    { success: false, code: 'rebind.processing', msg: 'processing', data: { cdkey: opaqueKey, retry_after: 30, account_info: { uid: key, created_at: '' }, status_code: 'rebind.processing' } },
  ];
  let index = 0;
  const { server, url } = await start({ env: { JZ_GOOGLE_API_BASE_URL: 'disabled',}, fetch: async () => json(results[index++]) });
  t.after(() => stop(server));
  for (const [position, expected] of results.entries()) {
    const operation = position === 0 ? 'check' : position === 4 ? 'claude_refresh' : 'activate';
    const body = operation === 'check' ? { cdkey: opaqueKey } : { cdkey: opaqueKey, session_info: sessionKey };
    const response = await post(url, providerPath(operation), body);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), expected);
  }
});

test('new mutations mark network timeouts uncertain and never retry or switch providers', async (t) => {
  let calls = 0;
  const hangingFetch: typeof fetch = async (_input, init) => {
    calls += 1;
    return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('timeout')), { once: true }));
  };
  const { server, url } = await start({ env: { JZ_GOOGLE_API_BASE_URL: 'disabled', API_BASE_URL: 'https://rainbow.example' }, timeoutMs: 15, fetch: hangingFetch });
  t.after(() => stop(server));
  for (const operation of ['activate', 'claude_refresh', 'refresh-subscription']) {
    const response = await post(url, providerPath(operation), operation === 'refresh-subscription' ? { session_info: 'token' } : { cdkey: opaqueKey, session_info: sessionKey });
    assert.equal(response.status, 504);
    const payload = await response.json();
    assert.equal(payload.success, false);
    assert.equal(payload.code, 'UPSTREAM_TIMEOUT');
    assert.equal(payload.uncertain, operation === 'refresh-subscription' ? undefined : true);
  }
  assert.equal(calls, 3);
});

test('new request schemas reject extra fields, unsupported aliases and malformed credentials before forwarding', async (t) => {
  let calls = 0;
  const { server, url } = await start({ env: { JZ_GOOGLE_API_BASE_URL: 'disabled',}, fetch: async () => { calls += 1; throw new Error('unexpected'); } });
  t.after(() => stop(server));
  for (const [operation, body] of [
    ['check', { cdkey: opaqueKey, target: 'https://external.example' }],
    ['activate', { cdkey: opaqueKey, uid: 'not-a-uuid' }],
    ['activate', { cdkey: opaqueKey, uid: key, force: 1 }],
    ['activate', { cdkey: opaqueKey, session_info: sessionKey, platform: 'ios' }],
    ['activate', { cdkey: opaqueKey, session_info: [], uid: key }],
    ['claude_refresh', { cdkey: opaqueKey, session_info: 'invalid-session' }],
    ['claude_refresh', { cdkey: opaqueKey, session_info: `sk-ant-sid${'x'.repeat(2000)}` }],
    ['service_status', { product: 'gpt10x' }],
    ['refresh-subscription', { session_info: {} }],
  ] as const) {
    const response = await post(url, providerPath(operation), body);
    assert.equal(response.status, 400, operation);
    assert.equal((await response.json()).code, 90004);
  }
  assert.equal((await fetch(`${url}${providerPath('activate')}`)).status, 405);
  assert.equal((await post(url, providerPath('private'), {})).status, 404);
  assert.equal(calls, 0);
});

test('documented session priority and UID fallback pass through without guessing credentials', async (t) => {
  const seen: unknown[] = [];
  const result = { success: false, code: 'account.session_invalid', msg: 'session invalid', data: '' };
  const { server, url } = await start({ env: { JZ_GOOGLE_API_BASE_URL: 'disabled',}, fetch: async (_input, init) => { seen.push(JSON.parse(String(init?.body))); return json(result); } });
  t.after(() => stop(server));
  const bodies = [
    { cdkey: opaqueKey, uid: key },
    { cdkey: opaqueKey, uid: key, session_info: null },
    { cdkey: opaqueKey, uid: key, session_info: '   ' },
    { cdkey: opaqueKey, uid: key, session_info: sessionKey },
    { cdkey: opaqueKey, uid: JSON.stringify({ session: { userId: key } }) },
  ];
  for (const body of bodies) {
    const response = await post(url, providerPath('activate'), body);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), result);
  }
  assert.deepEqual(seen, bodies);
});

test('HTTP errors remain separate, malformed successful schemas fail, and mutation HTML errors are uncertain', async (t) => {
  let response = json({ detail: 'throttled' }, 429);
  const { server, url } = await start({ env: { JZ_GOOGLE_API_BASE_URL: 'disabled',}, fetch: async () => response });
  t.after(() => stop(server));
  let result = await post(url, providerPath('check'), { cdkey: opaqueKey });
  assert.equal(result.status, 429);
  assert.equal((await result.json()).code, 'UPSTREAM_HTTP_ERROR');
  response = json({ success: true, msg: 'success', data: { ...redeemCard, use_status: '0' } });
  result = await post(url, providerPath('check'), { cdkey: opaqueKey });
  assert.equal(result.status, 502);
  response = json({ success: true, code: 'activation.completed', msg: 'success', data: { ...redeemCard, status_code: 'activation.ready' } });
  result = await post(url, providerPath('activate'), { cdkey: opaqueKey, uid: key });
  assert.equal(result.status, 502);
  assert.equal((await result.json()).uncertain, true);
  response = new Response('<html>gateway failure</html>', { status: 502 });
  result = await post(url, providerPath('activate'), { cdkey: opaqueKey, uid: key });
  assert.equal(result.status, 502);
  assert.equal((await result.json()).uncertain, true);
});

test('Redeem rate limits preserve Retry-After for both business envelopes and generated errors', async (t) => {
  let reply = json({ success: false, code: 'rate_limited', msg: 'wait', data: '' }, 429);
  const { server, url } = await start({ env: { JZ_GOOGLE_API_BASE_URL: 'disabled',}, fetch: async () => reply });
  t.after(() => stop(server));
  for (const body of [
    { success: false, code: 'rate_limited', msg: 'wait', data: '' }, { detail: 'throttled' },
  ]) {
    reply = new Response(JSON.stringify(body), { status: 429, headers: { 'Retry-After': '12' } });
    const response = await post(url, providerPath('check'), { cdkey: opaqueKey });
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('Retry-After'), '12');
  }
  reply = new Response('<html>unavailable</html>', { status: 503, headers: { 'Retry-After': '25' } });
  const response = await post(url, providerPath('activate'), { cdkey: opaqueKey, uid: key });
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('Retry-After'), '25');
  assert.equal((await response.json()).uncertain, true);
});

test('upstream response size is bounded and rejects oversized mutations without claiming completion', async (t) => {
  let canceled = false;
  const { server, url } = await start({ env: { JZ_GOOGLE_API_BASE_URL: 'disabled',}, fetch: async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode('x'.repeat(2 * 1024 * 1024 + 1))); },
    cancel() { canceled = true; },
  })) });
  t.after(() => stop(server));
  const response = await post(url, providerPath('activate'), { cdkey: opaqueKey, uid: key });
  assert.equal(response.status, 502);
  const payload = await response.json();
  assert.equal(payload.code, 'UPSTREAM_INVALID_RESPONSE');
  assert.equal(payload.uncertain, true);
  assert.equal(canceled, true);
});

test('Claude refresh validates successful response fields and preserves documented terminal remedies', async (t) => {
  let data: unknown = {};
  let code = 'rebind.success';
  const { server, url } = await start({ env: { JZ_GOOGLE_API_BASE_URL: 'disabled',}, fetch: async () => json({ success: true, code, msg: 'success', data }) });
  t.after(() => stop(server));
  for (const next of [{}, { cdkey: opaqueKey, uid: key, replayed: 'true' }, { cdkey: opaqueKey, uid: key, replayed_at: -1 }]) {
    data = next;
    const response = await post(url, providerPath('claude_refresh'), { cdkey: opaqueKey, session_info: sessionKey });
    assert.equal(response.status, 502);
    assert.equal((await response.json()).uncertain, true);
  }
  code = 'rebind.remedy_result';
  data = { status_code: code, note: 'Original asynchronous result' };
  const response = await post(url, providerPath('claude_refresh'), { cdkey: opaqueKey, session_info: sessionKey });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).data, data);
});

test('provider responses expose documented fields without upstream secrets, including nested refresh details', async (t) => {
  let reply: unknown = { ...ready, secret: 'private', data: { ...redeemCard, session_info: 'private', accessToken: 'private' } };
  const { server, url } = await start({ env: { JZ_GOOGLE_API_BASE_URL: 'disabled',}, fetch: async () => json(reply) });
  t.after(() => stop(server));
  const check = await post(url, providerPath('check'), { cdkey: opaqueKey });
  assert.deepEqual(await check.json(), ready);
  reply = { success: false, code: 'rebind.no_entitlement', msg: 'uncredited', data: {
    status_code: 'rebind.no_entitlement', account_info: { uid: key, created_at: '', sessionKey: 'private' }, session_info: 'private',
  } };
  const refresh = await post(url, providerPath('claude_refresh'), { cdkey: opaqueKey, session_info: sessionKey });
  assert.deepEqual(await refresh.json(), { success: false, code: 'rebind.no_entitlement', msg: 'uncredited', data: {
    status_code: 'rebind.no_entitlement', account_info: { uid: key, created_at: '' },
  } });
  reply = { success: false, code: 'account.session_invalid', msg: 'invalid', data: { verify_result: { accessToken: 'private' }, user_id: '' } };
  assert.equal((await post(url, providerPath('refresh-subscription'), { session_info: 'token' })).status, 502);
});

test('Rainbow resolver returns normalized vendor identifiers and only documented card fields', async (t) => {
  const { server, url } = await start({ env: { JZ_GOOGLE_API_BASE_URL: 'disabled', API_BASE_URL: 'https://rainbow.example', REDEEMGPT_API_BASE_URL: 'disabled' },
    fetch: async () => json({ code: 0, msg: 'success', data: { ...rainbowCard, inspection_key: 'private' } }) });
  t.after(() => stop(server));
  const response = await post(url, '/api/card/resolve', { card_key: key, vendor: 'CLAUDE' });
  assert.deepEqual((await response.json()).data, { provider: 'rainbow', vendor: 'claude', card: rainbowCard });
});
