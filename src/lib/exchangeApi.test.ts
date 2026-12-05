import test from 'node:test';
import assert from 'node:assert/strict';
import { exchangeApi, ExchangeApiError } from './exchangeApi';
import { describeExchangePlan, isExchangeTerminal, parseExchangeCodes, parseExchangeSession } from './exchangeTypes';
import { api, ApiError } from './api';

const reply = (data: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json', ...headers },
});
const session = JSON.stringify({ accessToken: 'access', sessionToken: 'session', user: { email: 'user@example.com' }, planType: 'plus' });

test('Exchange requires both session credentials, allows existing plans, and supports documented aliases and email locations', () => {
  assert.equal(parseExchangeSession(session).email, 'user@example.com');
  const alternate = JSON.stringify({ access_token: 'a', session_token: 's', account: { email: 'alternate@example.com' } });
  assert.equal(parseExchangeSession(alternate).session, alternate);
  assert.equal(parseExchangeSession('{"accessToken":"a","sessionToken":"s","user":{"email":""},"email":"fallback@example.com"}').email, 'fallback@example.com');
  for (const input of ['null', '[]', '{}', 'invalid']) assert.throws(() => parseExchangeSession(input));
  assert.throws(() => parseExchangeSession('{"accessToken":"a","email":"user@example.com"}'), /sessionToken/);
  assert.throws(() => parseExchangeSession('{"sessionToken":"s","email":"user@example.com"}'), /accessToken/);
  assert.throws(() => parseExchangeSession('{"sessionToken":"s","accessToken":"a"}'), /email/);
});

test('Exchange distinguishes subscription, one-time credits and renewal without guessing unknown plans or terminal states', () => {
  for (const plan of ['go', 'plus', 'lite', 'pro', 'max']) assert.equal(describeExchangePlan(plan).kind, 'subscription');
  for (const plan of ['c250', 'c500', 'c1000', 'c2000', 'c2500']) assert.equal(describeExchangePlan(plan).kind, 'credits');
  for (const plan of ['rgo', 'rplus', 'rlite', 'rpro', 'rmax']) assert.equal(describeExchangePlan(plan).kind, 'renewal');
  assert.equal(describeExchangePlan('lite').name, 'ChatGPT Pro Lite');
  assert.deepEqual(describeExchangePlan('custom-next'), { name: 'custom-next', kind: 'unknown' });
  for (const plan of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
    assert.deepEqual(describeExchangePlan(plan), { name: plan, kind: 'unknown' });
  }
  assert.equal(describeExchangePlan('').kind, 'unknown');
  for (const status of ['pending', 'submitted', 'manual_review', 'future_status', '']) assert.equal(isExchangeTerminal(status), false);
  for (const status of ['completed', 'failed']) assert.equal(isExchangeTerminal(status), true);
  assert.deepEqual(parseExchangeCodes('KEY1,KEY2;KEY1\nKEY3'), ['KEY1', 'KEY2', 'KEY3']);
  assert.throws(() => parseExchangeCodes(Array.from({ length: 101 }, (_, i) => `KEY${i}`).join(',')), /100/);
});

test('Exchange preserves native HTTP 200 business errors and original recharge closure without locking a refused mutation', async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (path) => {
    if (String(path).endsWith('verify-cdk')) return reply({ valid: false, code: 'recharge_closed', error: '服务升级中' });
    if (String(path).endsWith('check-subscription')) return reply({ ok: false, code: 'invalid_session', error: 'Invalid session' });
    calls++;
    return reply({ code: 'recharge_closed', error: '服务升级中' }, 503);
  };
  try {
    assert.deepEqual(await exchangeApi.verify('closed'), { valid: false, code: 'recharge_closed', error: '服务升级中' });
    assert.equal((await exchangeApi.checkSubscription('access-only')).ok, false);
    for (let i = 0; i < 2; i++) await assert.rejects(exchangeApi.createTask('closed-refused', session), error => error instanceof ExchangeApiError && error.message === '服务升级中' && !error.uncertain);
    assert.equal(calls, 2);
  } finally { globalThis.fetch = original; }
});

test('Exchange retains conflict task identity and Retry-After for explicit recovery rather than retrying a mutation', async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return calls === 1 ? reply({ error: 'Task already exists', task_id: 'retained-task', status: 'submitted' }, 409)
      : reply({ error: 'Too many requests' }, 429, { 'Retry-After': '7' });
  };
  try {
    await assert.rejects(exchangeApi.createTask('conflict-known', session), error => error instanceof ExchangeApiError && error.taskId === 'retained-task' && error.task_status === 'submitted' && !error.uncertain);
    await assert.rejects(exchangeApi.lookupTask('rate-limited'), error => error instanceof ExchangeApiError && error.status === 429 && error.retryAfter === 7 && !error.uncertain);
    assert.equal(calls, 2);
  } finally { globalThis.fetch = original; }
});

test('a known local configuration refusal allows retry after the supplier is configured', async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return calls === 1 ? reply({ code: 'NOT_CONFIGURED' }, 503)
      : reply({ task_id: 'configured-task', status: 'submitted', message: 'accepted' });
  };
  try {
    await assert.rejects(exchangeApi.createTask('configured-later', session), error => error instanceof ExchangeApiError && !error.uncertain);
    assert.equal((await exchangeApi.createTask('configured-later', session)).task_id, 'configured-task');
    assert.equal(calls, 2);
  } finally { globalThis.fetch = original; }
});

test('unknown Exchange error codes preserve the string fallback', () => {
  for (const code of ['__proto__', 'constructor', 'toString']) {
    assert.equal(new ExchangeApiError(400, { code }).message, 'Не удалось выполнить запрос. Попробуйте позже.');
  }
});

test('Exchange overlapping create stays blocked through a concurrent check; uncertainty clears only through explicit reconciliation', async () => {
  const original = globalThis.fetch;
  let rejectRequest!: (error: Error) => void;
  let mutations = 0;
  globalThis.fetch = (path) => {
    if (String(path).endsWith('verify-cdk')) return Promise.resolve(reply({ valid: true, plan_type: 'plus' }));
    mutations++;
    return new Promise((_resolve, reject) => { rejectRequest = reject; });
  };
  try {
    const first = exchangeApi.createTask('Guard-Cdk', session);
    await exchangeApi.verify('Guard-Cdk');
    exchangeApi.confirmState('guard-cdk');
    await assert.rejects(exchangeApi.createTask('guard-cdk', session), error => error instanceof ExchangeApiError && error.code === 'OPERATION_PENDING');
    rejectRequest(new Error('disconnected'));
    await assert.rejects(first, error => error instanceof ExchangeApiError && error.uncertain);
    await exchangeApi.verify('Guard-Cdk');
    await assert.rejects(exchangeApi.createTask('GUARD-CDK', session), error => error instanceof ExchangeApiError && error.code === 'OPERATION_UNCERTAIN');
    assert.equal(mutations, 1);
    exchangeApi.confirmState('Guard-Cdk');
    globalThis.fetch = async () => reply({ task_id: 'new-task', status: 'submitted', message: 'accepted' });
    assert.equal((await exchangeApi.createTask('Guard-Cdk', session)).task_id, 'new-task');
  } finally { globalThis.fetch = original; }
});

test('Exchange cancellation failure cannot automatically resubmit and shares the explicit reconciliation guard', async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error('lost'); };
  try {
    await assert.rejects(exchangeApi.cancelTask('cancel-uncertain'), error => error instanceof ExchangeApiError && error.uncertain);
    await assert.rejects(exchangeApi.cancelTask('cancel-uncertain'), error => error instanceof ExchangeApiError && error.code === 'OPERATION_UNCERTAIN');
    assert.equal(calls, 1);
    exchangeApi.confirmState('cancel-uncertain');
    globalThis.fetch = async () => reply({ ok: true, message: 'Cancelled', plan_type: '' });
    assert.equal((await exchangeApi.cancelTask('cancel-uncertain')).ok, true);
  } finally { globalThis.fetch = original; }
});

test('Exchange queries by CDK, preserves missing batch entries as absence, and supports both documented lookup methods', async () => {
  const original = globalThis.fetch;
  const calls: { url: string; method?: string; body?: unknown }[] = [];
  globalThis.fetch = async (path, options) => {
    calls.push({ url: String(path), method: options?.method, body: options?.body ? JSON.parse(String(options.body)) : undefined });
    return reply({ tasks: [] });
  };
  try {
    await exchangeApi.lookupTask('opaque&=key');
    assert.equal(new URL(calls[0].url, 'http://localhost').searchParams.get('cdk_code'), 'opaque&=key');
    assert.equal(new URL(calls[0].url, 'http://localhost').searchParams.has('task_id'), false);
    assert.deepEqual(await exchangeApi.lookupTasks(['A', 'B'], 'GET'), { tasks: [] });
    assert.equal(new URL(calls[1].url, 'http://localhost').searchParams.get('codes'), 'A,B');
    await exchangeApi.lookupTasks(['A', 'B'], 'POST');
    assert.deepEqual(calls[2].body, { codes: ['A', 'B'] });
  } finally { globalThis.fetch = original; }
});

test('Exchange batch returns every partial result with a server-bound idempotency header and recognizes a replay', async () => {
  const original = globalThis.fetch;
  let sent: RequestInit | undefined;
  const batch = { batch_id: 'b1', accepted: 1, rejected: 1, conflict: 1, results: [
    { index: 0, cdk_code: 'A', status: 'accepted', task_id: 't1' },
    { index: 1, cdk_code: 'B', status: 'rejected', code: 'cdk_replaced', error: 'Replaced' },
    { index: 2, cdk_code: 'C', status: 'conflict', code: 'task_in_progress', task_id: 't3' },
  ] };
  globalThis.fetch = async (_path, options) => { sent = options; return reply(batch, 200, { 'Idempotent-Replay': 'true' }); };
  try {
    const result = await exchangeApi.createBatch([{ cdk_code: 'A', session_json: session, ref: 'ref-a' }], 'stable-idempotency');
    assert.equal(result.results.length, 3);
    assert.equal(result.results[1].code, 'cdk_replaced');
    assert.equal(result.replayed, true);
    assert.equal(new Headers(sent?.headers).get('Idempotency-Key'), 'stable-idempotency');
    assert.equal(new Headers(sent?.headers).has('X-API-Key'), false);
    assert.deepEqual(JSON.parse(String(sent?.body)), { items: [{ cdk_code: 'A', session_json: session, ref: 'ref-a' }] });
  } finally { globalThis.fetch = original; }
});

test('Exchange malformed mutation response is uncertain, without an automatic retry', async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response('<html>Gateway error</html>', { status: 502 }); };
  try {
    await assert.rejects(exchangeApi.createTask('bad-json', session), error => error instanceof ExchangeApiError && error.uncertain && error.code === 'INVALID_RESPONSE');
    await assert.rejects(exchangeApi.createTask('bad-json', session), error => error instanceof ExchangeApiError && error.code === 'OPERATION_UNCERTAIN');
    assert.equal(calls, 1);
  } finally { globalThis.fetch = original; }
});

test('shared supplier discovery preserves Retry-After and operator recharge closure text', async () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;
  Object.assign(globalThis, { window: { setTimeout, clearTimeout } });
  globalThis.fetch = async () => reply({ code: 'rate_limited', msg: '请稍后再试', data: null }, 429, { 'Retry-After': '12' });
  try {
    await assert.rejects(api.resolveCard('not-a-guessed-prefix'), error => error instanceof ApiError && error.retryAfter === 12 && error.message === '请稍后再试');
    globalThis.fetch = async () => reply({ code: 'recharge_closed', msg: 'Оператор временно остановил приём', data: null }, 503);
    await assert.rejects(api.resolveCard('not-a-guessed-prefix'), error => error instanceof ApiError && error.code === 'recharge_closed' && error.message === 'Оператор временно остановил приём' && !error.uncertain);
  } finally { globalThis.fetch = originalFetch; Object.assign(globalThis, { window: originalWindow }); }
});
