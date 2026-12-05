import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type Server, type ServerResponse } from 'node:http';
import test from 'node:test';
import { createApp, type AppOptions } from './app.js';
import { detectExchangeCard, ExchangeError, exchangeBaseUrl } from './exchange.js';

const cdk = 'PLUS-PH-EXAMPLE-CODE';
const session = JSON.stringify({ access_token: 'private-access-token', session_token: 'private-session-token', account: { email: 'user@example.com' }, planType: 'plus' });
const task = { task_id: 'TASK-example', cdk_code: cdk, plan_type: 'plus', account_email: 'user@example.com',
  task_status: 'submitted', created_at: '2026-10-06 15:00:00', updated_at: '2026-10-06 15:00:01' };
const prefix = '/api/providers/exchange';
const baseEnv = { JZ_GOOGLE_API_BASE_URL: 'disabled', REDEEMGPT_API_BASE_URL: 'disabled', EXCHANGE_API_BASE_URL: 'https://exchange.example', EXCHANGE_API_KEY: 'private-operator-key' };
const queue = { status: 'ok', pending_count: 3, at: '2026-10-06T15:00:00+08:00' };

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}
async function start(options: AppOptions, prepareResponse?: (response: ServerResponse) => void) {
  const app = createApp(options);
  const server = createServer((request, response) => { prepareResponse?.(response); app(request, response); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('address');
  return { server, url: `http://127.0.0.1:${address.port}` };
}
function stop(server: Server) {
  return new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}
function post(url: string, path: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(`${url}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
}

test('Exchange task and batch replies must belong to the requested CDKs', async (t) => {
  let reply: unknown = { ...task, cdk_code: 'UNREQUESTED' };
  const app = await start({ env: baseEnv, fetch: async () => json(reply) });
  t.after(() => stop(app.server));
  const single = await fetch(`${app.url}${prefix}/lookup/task?cdk_code=${cdk}`);
  assert.equal(single.status, 502);
  reply = { tasks: [{ ...task, cdk_code: 'UNREQUESTED' }] };
  const bulk = await post(app.url, `${prefix}/lookup/tasks`, { codes: [cdk] });
  assert.equal(bulk.status, 502);
  reply = { batch_id: 'batch', accepted: 1, rejected: 0, conflict: 0,
    results: [{ index: 0, cdk_code: 'UNREQUESTED', status: 'accepted', task_id: task.task_id }] };
  const batch = await post(app.url, `${prefix}/partner/tasks/batch`, { items: [{ cdk_code: cdk, session_json: session }] });
  assert.equal(batch.status, 502);
  assert.equal((await batch.json()).uncertain, true);
  reply = { ...task, cdk_code: cdk.toLowerCase() };
  assert.equal((await fetch(`${app.url}${prefix}/lookup/task?cdk_code=${cdk}`)).status, 200);
});

test('Exchange accepts both documented base URL forms, requires operator configuration, and never exposes operator key', async (t) => {
  for (const value of ['https://exchange.example', 'https://exchange.example/', 'https://exchange.example/api/v1', 'https://exchange.example/api/v1/']) {
    assert.equal(exchangeBaseUrl(value), 'https://exchange.example/api/v1');
  }
  for (const value of [undefined, 'disabled', 'https://user:secret@example.com', 'https://example.com?api_key=secret', 'https://example.com/private', 'ftp://example.com']) assert.equal(exchangeBaseUrl(value), null);
  const configured = await start({ env: baseEnv });
  const unconfigured = await start({ env: { JZ_GOOGLE_API_BASE_URL: 'disabled', REDEEMGPT_API_BASE_URL: 'disabled' } });
  t.after(async () => { await stop(configured.server); await stop(unconfigured.server); });
  const config = await (await fetch(`${configured.url}/api/config`)).json();
  assert.equal(config.configured, true);
  assert.deepEqual(config.providers.exchange, { configured: true, batchConfigured: true });
  assert.equal(JSON.stringify(config).includes('private-operator-key'), false);
  assert.equal(JSON.stringify(config).includes('exchange.example'), false);
  const response = await fetch(`${unconfigured.url}${prefix}/`);
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, 'NOT_CONFIGURED');
});

test('Exchange preserves optional batch references including empty and whitespace strings', async (t) => {
  const app = await start({ env: baseEnv, fetch: async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    return json({ batch_id: 'references', accepted: 1, rejected: 0, conflict: 0,
      results: [{ index: 0, cdk_code: cdk, ref: body.items[0].ref, status: 'accepted', task_id: task.task_id }] });
  } });
  t.after(() => stop(app.server));
  for (const ref of ['', '   ', 'r'.repeat(1025)]) {
    const response = await post(app.url, `${prefix}/partner/tasks/batch`, { items: [{ cdk_code: cdk, session_json: session, ref }] });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).results[0].ref, ref);
  }
});

test('all Exchange non-stream operations preserve their documented contract and only use server API authentication', async (t) => {
  const summary = { account_email: 'user@example.com', plan_type: 'plus', subscription_plan: 'chatgptplusplan',
    has_active_subscription: true, expires_at: null, renews_at: '2026-11-06', cancels_at: null, billing_currency: 'usd',
    billing_period: 'monthly', purchase_origin_platform: 'web', will_renew: true, subscription_cancelled_detected: false };
  const receipt = { batch_id: 'batch-example', accepted: 1, rejected: 1, conflict: 1, results: [
    { index: 0, ref: 'order-1', cdk_code: cdk, status: 'accepted', task_id: 'TASK-example', task_status: 'submitted' },
    { index: 1, cdk_code: 'INVALID', status: 'rejected', code: 'invalid_session', error: 'Session JSON 格式不完整' },
    { index: 2, cdk_code: 'ALREADY-SUBMITTED', status: 'conflict', code: 'task_in_progress', error: '处理中', task_id: 'TASK-existing', task_status: 'pending' },
  ] };
  const cases = [
    { method: 'GET', path: '/', reply: { status: 'ok', message: 'API v1 is available' } },
    { method: 'GET', path: '/announcement', reply: { enabled: true, content: 'Maintenance', updated_at: '' } },
    { method: 'POST', path: '/recharge/verify-cdk', body: { cdk_code: cdk }, reply: { valid: true, plan_type: 'plus', country: 'PH', refresh_remaining: 3 } },
    { method: 'POST', path: '/recharge/create-task', body: { cdk_code: cdk, session_json: session }, reply: { task_id: task.task_id, status: 'submitted', message: 'submitted' } },
    { method: 'POST', path: '/recharge/cancel-task', body: { cdk_code: cdk }, reply: { ok: true, message: 'cancelled', plan_type: 'plus' } },
    { method: 'POST', path: '/recharge/challenge-resolved', body: { cdk_code: cdk, task_id: task.task_id }, reply: { status: 'resolved' } },
    { method: 'POST', path: '/recharge/check-subscription', body: { token_input: 'access-token' }, reply: { ok: true, summary } },
    { method: 'GET', path: '/recharge/queue-status', reply: queue },
    { method: 'GET', path: `/lookup/task?cdk_code=${cdk}`, reply: task },
    { method: 'GET', path: `/lookup/tasks?codes=${cdk},SECOND`, reply: { tasks: [task] } },
    { method: 'POST', path: '/lookup/tasks', body: { codes: [cdk, 'SECOND; THIRD'] }, reply: { tasks: [task] } },
    { method: 'POST', path: '/partner/tasks/batch', body: { items: [{ cdk_code: cdk, session_json: session, ref: 'order-1' },
      { cdk_code: 'INVALID', session_json: '{}' }, { cdk_code: 'ALREADY-SUBMITTED', session_json: session }] }, reply: receipt },
  ];
  let index = 0;
  const app = await start({ env: { ...baseEnv, EXCHANGE_API_BASE_URL: 'https://exchange.example/api/v1/' }, fetch: async (input, init) => {
    const example = cases[index++]!;
    const url = new URL(String(input));
    const expectedUrl = `https://exchange.example/api/v1${example.path === '/' ? '' : example.path}`;
    assert.equal(decodeURIComponent(url.toString()), expectedUrl);
    assert.equal(init?.method, example.method);
    assert.equal(init?.redirect, 'error');
    const headers = init?.headers as Record<string, string>;
    assert.equal(headers['X-API-Key'], 'private-operator-key');
    assert.equal(headers.Authorization, undefined);
    assert.deepEqual(init?.body ? JSON.parse(String(init.body)) : undefined, example.body);
    if (example.path === '/partner/tasks/batch') assert.equal(headers['Idempotency-Key'], 'batch-idempotency-1');
    return json(example.reply, 200, example.path === '/partner/tasks/batch' ? { 'Idempotent-Replay': 'true' } : {});
  } });
  t.after(() => stop(app.server));
  for (const example of cases) {
    const response = example.method === 'GET' ? await fetch(`${app.url}${prefix}${example.path}`)
      : await post(app.url, `${prefix}${example.path}`, example.body, { 'Idempotency-Key': 'batch-idempotency-1', 'X-API-Key': 'browser-key' });
    assert.equal(response.status, 200, example.path);
    assert.deepEqual(await response.json(), example.reply, example.path);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    if (example.path === '/partner/tasks/batch') assert.equal(response.headers.get('Idempotent-Replay'), 'true');
  }
  assert.equal(index, cases.length);
});

test('Exchange rejection, closure, replaced keys, cancellation races, rate limits and partial receipts remain business responses', async (t) => {
  const cases = [
    { path: '/recharge/verify-cdk', status: 200, payload: { valid: false, code: 'recharge_closed', error: 'Service temporarily closed: operator announcement' } },
    { path: '/recharge/verify-cdk', status: 200, payload: { valid: false, code: 'cdk_replaced', error: '该卡密已更换' } },
    { path: '/recharge/verify-cdk', status: 200, payload: { valid: false, pending: true, error: '处理中' } },
    { path: '/recharge/cancel-task', status: 409, payload: { code: 'already_running', error: '任务已经开始处理，无法取消' } },
    { path: '/recharge/create-task', status: 409, payload: { error: '处理中', task_id: 'TASK-existing', status: 'submitted' } },
    { path: '/recharge/create-task', status: 503, payload: { code: 'recharge_closed', error: 'Operator message' } },
    { path: '/recharge/check-subscription', status: 200, payload: { ok: false, code: 'invalid_session', error: 'Session expired' } },
    { path: '/recharge/verify-cdk', status: 429, payload: { code: 'rate_limited', error: 'Slow down' } },
    { path: '/partner/tasks/batch', status: 409, payload: { code: 'idempotency_key_reused', error: 'Already used' } },
  ];
  let index = 0;
  const app = await start({ env: baseEnv, fetch: async () => { const next = cases[index++]!; return json(next.payload, next.status, { 'Retry-After': '12' }); } });
  t.after(() => stop(app.server));
  for (const example of cases) {
    const body = example.path === '/partner/tasks/batch' ? { items: [{ cdk_code: cdk, session_json: session }] }
      : example.path === '/recharge/check-subscription' ? { token_input: 'token' }
        : { cdk_code: cdk, ...(example.path === '/recharge/create-task' ? { session_json: session } : {}) };
    const response = await post(app.url, `${prefix}${example.path}`, body);
    assert.equal(response.status, example.status);
    assert.deepEqual(await response.json(), example.payload);
    assert.equal(response.headers.get('Retry-After'), '12');
  }
});

test('replacement route, arbitrary upstream targets, browser API keys and incomplete sessions cannot reach Exchange', async (t) => {
  let calls = 0;
  const app = await start({ env: baseEnv, fetch: async () => { calls += 1; throw new Error('unexpected'); } });
  t.after(() => stop(app.server));
  for (const [path, body] of [
    ['/recharge/refresh-cdk', { cdk_code: cdk }], ['/private', {}], ['/recharge/verify-cdk', { cdk_code: cdk, target: 'https://evil.example' }],
    ['/recharge/create-task', { cdk_code: cdk, session_json: '{"accessToken":"token","email":"user@example.com"}' }],
    ['/recharge/create-task', { cdk_code: cdk, session_json: 'raw-token' }], ['/recharge/create-task', { cdk_code: cdk, session_json: '{}' }],
    ['/lookup/tasks', { codes: Array.from({ length: 101 }, (_, i) => `CDK-${i}`) }],
    ['/partner/tasks/batch', { items: Array(51).fill({ cdk_code: cdk, session_json: session }) }],
    ['/recharge/verify-cdk?api_key=browser-key', { cdk_code: cdk }],
  ] as const) {
    assert.ok([400, 404].includes((await post(app.url, `${prefix}${path}`, body)).status), path);
  }
  const method = await fetch(`${app.url}${prefix}/recharge/create-task`);
  assert.equal(method.status, 405);
  assert.equal(method.headers.get('Allow'), 'POST');
  assert.equal((await fetch(`${app.url}${prefix}/recharge/queue-events?api_key=browser-key`)).status, 400);
  assert.equal(calls, 0);
});

test('batch parser supports the documented 1 MB limit without enlarging ordinary session routes', async (t) => {
  let calls = 0;
  const app = await start({ env: baseEnv, fetch: async () => { calls += 1; return json({ code: 'rate_limited', error: 'wait' }, 429); } });
  t.after(() => stop(app.server));
  const padded = JSON.stringify({ accessToken: 'token', sessionToken: 'session', email: 'user@example.com', padding: 'x'.repeat(35_000) });
  const body = { items: Array(3).fill({ cdk_code: cdk, session_json: padded }) };
  assert.equal((await post(app.url, `${prefix}/partner/tasks/batch`, body)).status, 429);
  const largeSession = JSON.stringify({ accessToken: 'token', sessionToken: 'session', email: 'user@example.com', padding: 'x'.repeat(60_000) });
  assert.equal((await post(app.url, `${prefix}/partner/tasks/batch`, { items: [{ cdk_code: cdk, session_json: largeSession }] })).status, 429);
  const tooLarge = await post(app.url, `${prefix}/partner/tasks/batch`, { items: Array(31).fill({ cdk_code: cdk, session_json: padded }) });
  assert.equal(tooLarge.status, 413);
  assert.equal((await tooLarge.json()).code, 'payload_too_large');
  assert.equal((await post(app.url, `${prefix}/recharge/create-task`, { cdk_code: cdk, session_json: `${padded}${' '.repeat(40_000)}` })).status, 413);
  assert.equal(calls, 2);
});

test('partner batch requires server key while public operations support anonymous supplier configuration', async (t) => {
  let calls = 0;
  const app = await start({ env: { ...baseEnv, EXCHANGE_API_KEY: '' }, fetch: async (_input, init) => {
    calls += 1;
    assert.equal((init?.headers as Record<string, string>)['X-API-Key'], undefined);
    return json({ valid: true, plan_type: 'c1000' });
  } });
  t.after(() => stop(app.server));
  const config = await (await fetch(`${app.url}/api/config`)).json();
  assert.deepEqual(config.providers.exchange, { configured: true, batchConfigured: false });
  assert.equal((await post(app.url, `${prefix}/partner/tasks/batch`, { items: [{ cdk_code: cdk, session_json: session }] })).status, 503);
  assert.deepEqual(await (await post(app.url, `${prefix}/recharge/verify-cdk`, { cdk_code: cdk })).json(), { valid: true, plan_type: 'c1000' });
  assert.equal(calls, 1);
});

test('key discovery recognizes Exchange verification and existing tasks without inferring from prefixes or changing other suppliers', async (t) => {
  let scenario = 'valid';
  const calls: string[] = [];
  const app = await start({ env: { ...baseEnv, API_BASE_URL: 'https://rainbow.example', REDEEMGPT_API_BASE_URL: 'https://redeem.example' }, fetch: async (input) => {
    const url = new URL(String(input));
    calls.push(url.origin + url.pathname);
    if (url.host === 'rainbow.example') return json({ code: 10002, msg: 'not found', data: null });
    if (url.host === 'redeem.example') return json({ success: false, code: 'cdk.not_found', msg: 'not found', data: '' });
    if (url.pathname.endsWith('/lookup/task')) return scenario === 'closed-without-task' ? json({ error: 'Task not found' }, 404) : json(task);
    if (scenario === 'valid') return json({ valid: true, plan_type: 'unlisted_new_plan', country: 'PH' });
    if (scenario === 'missing') return json({ valid: false, error: 'CDK不存在' });
    if (scenario === 'pending') return json({ valid: false, pending: true, cancellable: true, error: '处理中' });
    if (scenario.startsWith('closed')) return json({ valid: false, code: 'recharge_closed', error: 'Closed by operator' });
    return json({ valid: false, error: 'CDK已被使用' });
  } });
  t.after(() => stop(app.server));
  for (const next of ['valid', 'pending', 'used', 'closed-existing']) {
    scenario = next;
    const response = await post(app.url, '/api/card/resolve', { card_key: cdk, vendor: 'claude' });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.code, 0);
    assert.equal(result.data.provider, 'exchange');
    assert.equal(result.data.vendor, 'chatgpt');
    if (next === 'valid') assert.equal(result.data.card.plan_type, 'unlisted_new_plan');
    else assert.deepEqual(result.data.card.task, task);
  }
  scenario = 'missing';
  const beforeMissing = calls.length;
  assert.equal((await (await post(app.url, '/api/card/resolve', { card_key: cdk })).json()).code, 10002);
  assert.equal(calls.length - beforeMissing, 2);
  scenario = 'closed-without-task';
  const closed = await (await post(app.url, '/api/card/resolve', { card_key: cdk })).json();
  assert.equal(closed.code, 'recharge_closed');
  assert.equal(closed.msg, 'Closed by operator');
  assert.equal(closed.data, null);
  assert.ok(calls.every((path) => !path.includes('create-task') && !path.includes('cancel-task')));
});

test('discovery selects one confirmed owner, retains ambiguity and unconfirmed errors, and accepts future task states', async (t) => {
  let scenario = 'uncertain';
  const app = await start({ env: { ...baseEnv, API_BASE_URL: 'https://rainbow.example' }, fetch: async (input) => {
    const url = new URL(String(input));
    if (url.host === 'rainbow.example') return json(scenario === 'all-unconfirmed' ? { code: 10002, msg: 'not found', data: null }
      : { code: 0, msg: 'success', data: { status_text: 'ok', available: true, plan: 'Claude Pro', task_id: null } });
    if (scenario === 'uncertain' || scenario === 'all-unconfirmed') throw new Error('offline');
    if (url.pathname.endsWith('/lookup/task')) return json({ ...task, task_status: 'new_processing_state' });
    return json({ valid: true, plan_type: 'max' });
  } });
  t.after(() => stop(app.server));
  const key = '550e8400-e29b-41d4-a716-446655440000';
  const uncertain = await post(app.url, '/api/card/resolve', { card_key: key, vendor: 'claude' });
  assert.equal(uncertain.status, 200);
  const resolved = await uncertain.json();
  assert.equal(resolved.code, 0); assert.equal(resolved.data.provider, 'rainbow');
  scenario = 'all-unconfirmed';
  const unresolved = await post(app.url, '/api/card/resolve', { card_key: key, vendor: 'claude' });
  assert.equal(unresolved.status, 502);
  assert.equal((await unresolved.json()).code, 'UPSTREAM_UNAVAILABLE');
  scenario = 'ambiguous';
  const ambiguous = await post(app.url, '/api/card/resolve', { card_key: key, vendor: 'claude' });
  assert.equal(ambiguous.status, 409);
  assert.equal((await ambiguous.json()).code, 'AMBIGUOUS_PROVIDER');
  const status = await fetch(`${app.url}${prefix}/lookup/task?cdk_code=${cdk}`);
  assert.equal(status.status, 200);
  assert.equal((await status.json()).task_status, 'new_processing_state');
});

test('HTTP failures with a pending flag never establish Exchange ownership or trigger task enrichment', async (t) => {
  let status = 429;
  let calls = 0;
  const upstreamFetch = (async (input) => {
    calls += 1;
    assert.ok(String(input).endsWith('/recharge/verify-cdk'));
    return json({ valid: false, pending: true, code: status === 429 ? 'rate_limited' : 'invalid_api_key', error: 'Request refused' }, status);
  }) as typeof fetch;
  const app = await start({ env: baseEnv, fetch: upstreamFetch });
  t.after(() => stop(app.server));
  for (const nextStatus of [429, 401]) {
    status = nextStatus;
    const result = await detectExchangeCard({ baseUrl: 'https://exchange.example/api/v1', apiKey: null, upstreamFetch, timeoutMs: 100, mutationTimeoutMs: 100 }, cdk);
    assert.equal(result.recognized, false);
    assert.equal(result.missing, false);
    const response = await post(app.url, '/api/card/resolve', { card_key: cdk });
    assert.equal(response.status, status);
    assert.equal((await response.json()).data, null);
  }
  assert.equal(calls, 4);
});

test('resolution respects the longest Retry-After among all unconfirmed suppliers regardless of order or error envelope', async (t) => {
  let redeemDelay = '5';
  let exchangeDelay = '30';
  let detailError = false;
  const app = await start({ env: { ...baseEnv, API_BASE_URL: 'https://rainbow.example', REDEEMGPT_API_BASE_URL: 'https://redeem.example' }, fetch: async (input) => {
    const url = new URL(String(input));
    if (url.host === 'rainbow.example') return json({ code: 10002, msg: 'not found', data: null });
    if (url.host === 'redeem.example') return json(detailError ? { detail: 'throttled' }
      : { success: false, code: 'rate_limited', msg: 'throttled', data: '' }, 429, { 'Retry-After': redeemDelay });
    assert.ok(url.pathname.endsWith('/verify-cdk'));
    return json({ valid: false, pending: true, code: 'rate_limited', error: 'throttled' }, 429, { 'Retry-After': exchangeDelay });
  } });
  t.after(() => stop(app.server));
  for (const delays of [['5', '30', false], ['30', '5', false], ['30', '5', true]] as const) {
    [redeemDelay, exchangeDelay, detailError] = delays;
    const response = await post(app.url, '/api/card/resolve', { card_key: '550e8400-e29b-41d4-a716-446655440000', vendor: 'claude' });
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('Retry-After'), '30');
    assert.equal((await response.json()).data, null);
  }
});

test('sequential Exchange verification and task lookup share one discovery timeout and retain confirmed pending ownership', async () => {
  for (const pending of [false, true]) {
    let lookupWaitMs = 0;
    let calls = 0;
    const verification = pending ? { valid: false, error: '处理中', pending: true, cancellable: true }
      : { valid: false, error: 'CDK已被使用' };
    const options = { baseUrl: 'https://exchange.example/api/v1', apiKey: null, timeoutMs: 80, mutationTimeoutMs: 80,
      upstreamFetch: (async (input, init) => {
        calls += 1;
        if (String(input).endsWith('/verify-cdk')) {
          await new Promise((resolve) => setTimeout(resolve, 60));
          return json(verification);
        }
        const started = performance.now();
        return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => {
          lookupWaitMs = performance.now() - started;
          reject(new Error('abort'));
        }, { once: true }));
      }) as typeof fetch };
    if (pending) {
      const detected = await detectExchangeCard(options, cdk);
      assert.equal(detected.recognized, true);
      assert.deepEqual(detected.result.payload, verification);
    } else {
      await assert.rejects(detectExchangeCard(options, cdk), (error: unknown) => error instanceof ExchangeError
        && error.status === 504 && error.code === 'UPSTREAM_TIMEOUT');
    }
    assert.equal(calls, 2);
    assert.ok(lookupWaitMs < 50, `lookup received a second full timeout: ${lookupWaitMs} ms`);
  }
});

test('Stripe challenges are restricted to browser-safe fields and malformed/secret keys cannot pass through', async (t) => {
  let challenge: unknown = { type: 'stripe', client_secret: 'pi_example_secret_example', publishable_key: 'pk_live_example', secret_key: 'sk_live_private', token: 'private' };
  const app = await start({ env: baseEnv, fetch: async () => json({ ...task, challenge, session_json: session, api_key: 'private', accessToken: 'private' }) });
  t.after(() => stop(app.server));
  const response = await (await fetch(`${app.url}${prefix}/lookup/task?cdk_code=${cdk}`)).json();
  assert.deepEqual(response, { ...task, challenge: { type: 'stripe', client_secret: 'pi_example_secret_example', publishable_key: 'pk_live_example' } });
  challenge = { type: 'stripe', client_secret: 'pi_example_secret_example', publishable_key: 'sk_live_private' };
  assert.equal((await fetch(`${app.url}${prefix}/lookup/task?cdk_code=${cdk}`)).status, 502);
});

test('uncertain Exchange mutations time out once without retrying, while lookups stay read-only', async (t) => {
  let calls = 0;
  const app = await start({ env: baseEnv, timeoutMs: 15, fetch: async (_input, init) => {
    calls += 1;
    return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('abort')), { once: true }));
  } });
  t.after(() => stop(app.server));
  for (const [path, body] of [
    ['/recharge/create-task', { cdk_code: cdk, session_json: session }], ['/recharge/cancel-task', { cdk_code: cdk }],
    ['/recharge/challenge-resolved', { cdk_code: cdk, task_id: task.task_id }], ['/partner/tasks/batch', { items: [{ cdk_code: cdk, session_json: session }] }],
  ] as const) {
    const response = await post(app.url, `${prefix}${path}`, body);
    assert.equal(response.status, 504);
    const payload = await response.json();
    assert.equal(payload.code, 'UPSTREAM_TIMEOUT');
    assert.equal(payload.uncertain, true);
  }
  const lookup = await fetch(`${app.url}${prefix}/lookup/task?cdk_code=${cdk}`);
  assert.equal(lookup.status, 504);
  assert.equal((await lookup.json()).uncertain, undefined);
  assert.equal(calls, 5);
});

test('SSE forwards sanitized queue events through header authentication and closes the upstream when browser disconnects', async (t) => {
  let upstreamCancelled = false;
  const encoder = new TextEncoder();
  const app = await start({ env: baseEnv, fetch: async (input, init) => {
    assert.equal(String(input), 'https://exchange.example/api/v1/recharge/queue-events');
    assert.equal((init?.headers as Record<string, string>)['X-API-Key'], 'private-operator-key');
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`event: queue_status\r\ndata: ${JSON.stringify({ ...queue, api_key: 'private' })}\r\n\r\nevent: ping\ndata: {"at":"now","private":"secret"}\n\n`));
        init?.signal?.addEventListener('abort', () => { upstreamCancelled = true; try { controller.close(); } catch { /* already closed */ } }, { once: true });
      }, cancel() { upstreamCancelled = true; },
    });
    return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
  } });
  t.after(() => stop(app.server));
  const controller = new AbortController();
  const response = await fetch(`${app.url}${prefix}/recharge/queue-events`, { signal: controller.signal });
  assert.match(response.headers.get('Content-Type')!, /text\/event-stream/);
  assert.equal(response.headers.get('X-Accel-Buffering'), 'no');
  const reader = response.body!.getReader();
  let received = '';
  while (!received.includes('event: ping')) received += new TextDecoder().decode((await reader.read()).value);
  assert.ok(received.includes(`event: queue_status\ndata: ${JSON.stringify(queue)}`));
  assert.ok(received.includes('event: ping\ndata: {"at":"now"}'));
  assert.equal(received.includes('private'), false);
  controller.abort();
  await reader.cancel().catch(() => {});
  for (let attempt = 0; attempt < 50 && !upstreamCancelled; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(upstreamCancelled, true);
});

test('SSE connection failures preserve rate limit response and support fallback without exposing upstream HTML', async (t) => {
  const app = await start({ env: baseEnv, fetch: async () => json({ code: 'rate_limited', error: 'Wait for queue' }, 429, { 'Retry-After': '12' }) });
  t.after(() => stop(app.server));
  const response = await fetch(`${app.url}${prefix}/recharge/queue-events`);
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('Retry-After'), '12');
  assert.deepEqual(await response.json(), { code: 'rate_limited', error: 'Wait for queue' });
});

test('Exchange bulk lookup limits deduplicated codes rather than the raw number of entries', async (t) => {
  let calls = 0;
  const app = await start({ env: baseEnv, fetch: async () => { calls += 1; return json({ tasks: [task] }); } });
  t.after(() => stop(app.server));
  const response = await post(app.url, `${prefix}/lookup/tasks`, { codes: Array(101).fill(cdk) });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { tasks: [task] });
  assert.equal((await post(app.url, `${prefix}/lookup/tasks`, { codes: Array.from({ length: 101 }, (_, i) => `CDK-${i}`) })).status, 400);
  assert.equal(calls, 1);
});

test('Exchange rejects truncated batch receipts as uncertain without losing the original operation context', async (t) => {
  const app = await start({ env: baseEnv, fetch: async () => json({ batch_id: 'batch-example', accepted: 1, rejected: 0, conflict: 0,
    results: [{ index: 0, cdk_code: cdk, status: 'accepted', task_id: task.task_id }] }) });
  t.after(() => stop(app.server));
  const response = await post(app.url, `${prefix}/partner/tasks/batch`, { items: [
    { cdk_code: cdk, session_json: session }, { cdk_code: 'CDK-second', session_json: session },
  ] });
  assert.equal(response.status, 502);
  assert.equal((await response.json()).uncertain, true);
});

test('SSE size limit applies to each frame, allowing many small events in one upstream chunk', async (t) => {
  const count = 1000;
  const frame = `event: queue_status\ndata: ${JSON.stringify(queue)}\n\n`;
  assert.ok(frame.length * count > 65_536);
  const app = await start({ env: baseEnv, fetch: async () => new Response(frame.repeat(count), {
    headers: { 'Content-Type': 'text/event-stream' },
  }) });
  t.after(() => stop(app.server));
  const response = await fetch(`${app.url}${prefix}/recharge/queue-events`);
  const received = await response.text();
  assert.equal(received.split('event: queue_status').length - 1, count);
});

test('SSE accepts CR, LF and split CRLF endings and uses the last event field', async (t) => {
  const frames = [
    `event: ignored\revent: queue_status\rdata: ${JSON.stringify(queue)}\r\r`,
    `event: queue_status\ndata: ${JSON.stringify(queue)}\n\n`,
    `event: queue_status\r\ndata: ${JSON.stringify(queue)}\r\n\r\n`,
    `event: queue_status\nevent: ignored\ndata: ${JSON.stringify(queue)}\n\n`,
    `event: queue_status\nevent\ndata: ${JSON.stringify(queue)}\n\n`,
    `event:  queue_status\ndata: ${JSON.stringify(queue)}\n\n`,
  ];
  const stream = new ReadableStream<Uint8Array>({ start(controller) {
    // One character per chunk exercises all CRLF and field boundaries.
    for (const character of frames.join('')) controller.enqueue(new TextEncoder().encode(character));
    controller.close();
  } });
  const app = await start({ env: baseEnv, fetch: async () => new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } }) });
  t.after(() => stop(app.server));
  const response = await fetch(`${app.url}${prefix}/recharge/queue-events`);
  const received = await response.text();
  assert.equal(received.split('event: queue_status').length - 1, 3);
  assert.equal(received.split(`data: ${JSON.stringify(queue)}`).length - 1, 3);
});

test('SSE shutdown releases a connected client that never emits drain', { timeout: 2000 }, async (t) => {
  const shutdown = new AbortController();
  let canceled = false;
  let paused = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode(`event: queue_status\ndata: ${JSON.stringify(queue)}\n\n`)); },
    cancel() { canceled = true; },
  });
  const app = await start({ env: baseEnv, shutdownSignal: shutdown.signal,
    fetch: async () => new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } }) }, response => {
    const write = response.write.bind(response);
    response.write = ((...args: Parameters<typeof response.write>) => {
      const draining = write(...args);
      if (String(args[0]).startsWith('event:')) {
        paused = true;
        setImmediate(() => shutdown.abort());
        // The transport accepted the bytes but stays connected without a drain event.
        return false;
      }
      return draining;
    }) as typeof response.write;
  });
  t.after(() => stop(app.server));
  const received = await (await fetch(`${app.url}${prefix}/recharge/queue-events`)).text();
  assert.match(received, /event: queue_status/);
  assert.equal(paused, true);
  assert.equal(canceled, true);
});

test('HTTP 200 error-only Exchange replies cannot prove task ownership or mutation success', async (t) => {
  const upstreamFetch = (async (input) => String(input).endsWith('/recharge/verify-cdk')
    ? json({ valid: false, error: 'CDK已被使用' }) : json({ error: 'Task not found' })) as typeof fetch;
  const app = await start({ env: baseEnv, fetch: upstreamFetch });
  t.after(() => stop(app.server));
  await assert.rejects(detectExchangeCard({ baseUrl: 'https://exchange.example/api/v1', apiKey: null,
    upstreamFetch, timeoutMs: 1000, mutationTimeoutMs: 1000 }, cdk), error => error instanceof ExchangeError && error.code === 'UPSTREAM_INVALID_RESPONSE');
  const bulk = await post(app.url, `${prefix}/lookup/tasks`, { codes: [cdk] });
  assert.equal(bulk.status, 502);
  const mutation = await post(app.url, `${prefix}/recharge/create-task`, { cdk_code: cdk, session_json: session });
  assert.equal(mutation.status, 502);
  assert.equal((await mutation.json()).uncertain, true);
});
