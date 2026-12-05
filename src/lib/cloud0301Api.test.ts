import test from 'node:test';
import assert from 'node:assert/strict';
import { cloud0301Api, Cloud0301ApiError, cloud0301OrderMessage, cloud0301PlanName, cloud0301ProgressName, cloud0301RetrySeconds, cloud0301StatusLabel, parseCloud0301List } from './cloud0301Api';
import { canRetryCloud0301Order, isCloud0301Terminal, parseCloud0301Session, type Cloud0301Order } from './cloud0301Types';

const reply = (data: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const order: Cloud0301Order = { order_id: 'TASK-order', client_order_id: 'website-order', plan: 'plus', status: 'processing', reason_code: '', message: '处理中', cdk_returned: false, created_at: '2026-10-08T00:00:00Z', updated_at: '2026-10-08T00:00:00Z', finished_at: null, progress: [{ step: 'submitted', status: 'done', at: '2026-10-08T00:00:00Z' }] };
const verification = { cdk_code: 'Opaque-Cdk', valid: true, plan: 'plus', status: 'active', reason_code: 'cdk_active', expires_at: '', message: '' };

test('0301 sessions require accessToken only; email and optional account metadata are not required', () => {
  assert.deepEqual(parseCloud0301Session('{"accessToken":"access-only"}'), { session: '{"accessToken":"access-only"}', email: '' });
  assert.equal(parseCloud0301Session('{"accessToken":"a","user":{"email":"user@example.invalid"}}').email, 'user@example.invalid');
  for (const input of ['null', '[]', '{}', 'invalid', '{"sessionToken":"s"}', '{"accessToken":" "}']) assert.throws(() => parseCloud0301Session(input));
});

test('0301 unknown plans, reasons and progress steps use safe fallback without prototype lookups', () => {
  assert.equal(cloud0301PlanName('plus'), 'ChatGPT Plus');
  for (const value of ['future-plan', '__proto__', 'constructor', 'toString']) {
    assert.equal(cloud0301PlanName(value), `Тариф ${value}`);
    assert.equal(cloud0301ProgressName(value), undefined);
    assert.match(cloud0301OrderMessage({ ...order, reason_code: value }), /обрабатывается/);
    assert.match(new Cloud0301ApiError(400, { code: value, message: '不可理解' }).message, /Не удалось выполнить/);
  }
  for (const status of ['completed', 'returned', 'failed']) assert.equal(isCloud0301Terminal(status), true);
  assert.equal(isCloud0301Terminal('future-status'), false);
  assert.equal(canRetryCloud0301Order({ ...order, status: 'returned', cdk_returned: true }), true);
  for (const status of ['processing', 'completed'] as const) assert.equal(canRetryCloud0301Order({ ...order, status, cdk_returned: true }), false);
  assert.equal(canRetryCloud0301Order({ ...order, status: 'returned', cdk_returned: false }), false);
  assert.equal(cloud0301StatusLabel('returned'), 'Без списания');
  assert.match(cloud0301OrderMessage({ ...order, status: 'returned', reason_code: 'cdk_return_failed', cdk_returned: false }), /ещё не завершён/);
  assert.match(new Cloud0301ApiError(409, { code: 'NEW_ATTEMPT_FORBIDDEN' }).message, /дождитесь подтверждённого возврата/);
  assert.match(new Cloud0301ApiError(503, { code: 'STORE_UNAVAILABLE' }).message, /Хранилище/);
});

test('0301 lists preserve opaque case, deduplicate and limit entries; Retry-After accepts seconds and HTTP dates', () => {
  assert.deepEqual(parseCloud0301List('A,b;A\nb'), ['A', 'b']);
  assert.throws(() => parseCloud0301List(Array.from({ length: 101 }, (_, i) => `ID${i}`).join('\n')), /100/);
  assert.equal(cloud0301RetrySeconds('7'), 7);
  assert.equal(cloud0301RetrySeconds('0.1'), 1);
  assert.equal(cloud0301RetrySeconds('Thu, 08 Oct 2026 00:00:10 GMT', Date.parse('2026-10-08T00:00:00Z')), 10);
  assert.equal(cloud0301RetrySeconds('Thu, 08 Oct 2026 00:00:00 GMT', Date.parse('2026-10-08T00:00:10Z')), 0);
  assert.equal(cloud0301RetrySeconds('9'.repeat(400)), null);
  assert.equal(cloud0301RetrySeconds('999999999'), 86_400);
  for (const value of [null, '', ' ', 'Infinity', 'invalid']) assert.equal(cloud0301RetrySeconds(value), null);
});

test('0301 client covers all seven operations with local ownership credentials and no provider secrets', async () => {
  const original = globalThis.fetch;
  const calls: { url: string; method: string; body: unknown; headers: Headers }[] = [];
  globalThis.fetch = async (path, options) => {
    const url = String(path); calls.push({ url, method: options?.method ?? '', body: options?.body ? JSON.parse(String(options.body)) : undefined, headers: new Headers(options?.headers) });
    if (url.endsWith('/cdk/verify')) return reply(verification);
    if (url.endsWith('/capacity')) return reply({ available: true, paused: false, plans: { plus: 'ok', future: 'low' } });
    if (url.endsWith('/ping')) return reply({ ok: true, server_time: '2026-10-08T00:00:00Z' });
    if (url.endsWith('/orders/query')) return reply({ orders: [order], not_found: ['missing'] });
    if (url.endsWith('/orders')) return reply({ order, duplicate: false });
    return reply({ order });
  };
  try {
    await cloud0301Api.verify('Opaque-Cdk');
    await cloud0301Api.capacity(); await cloud0301Api.ping();
    await cloud0301Api.lookupOrder('Opaque-Cdk', order.order_id);
    await cloud0301Api.lookupClientOrder('Opaque-Cdk', order.client_order_id);
    await cloud0301Api.queryOrders({ order_ids: [order.order_id, 'missing'], client_order_ids: [], cdk_codes: ['Opaque-Cdk'] });
    await cloud0301Api.create({ cdk_code: 'Opaque-Cdk', session: '{"accessToken":"a"}', client_order_id: order.client_order_id });
    assert.equal(calls.length, 7);
    assert.deepEqual(calls[3].body, { cdk_code: 'Opaque-Cdk', order_id: order.order_id });
    assert.deepEqual(calls[4].body, { cdk_code: 'Opaque-Cdk', client_order_id: order.client_order_id });
    assert.deepEqual(calls[5].body, { order_ids: [order.order_id, 'missing'], client_order_ids: [], cdk_codes: ['Opaque-Cdk'] });
    for (const call of calls) {
      assert.match(call.url, /^\/api\/providers\/cloud0301\//);
      assert.equal(call.headers.has('X-Api-Key'), false); assert.equal(call.headers.has('X-Signature'), false);
    }
  } finally { globalThis.fetch = original; }
});

test('0301 success validators reject malformed fields and mismatched identities without hiding uncertain creation', async () => {
  const original = globalThis.fetch;
  const invalidOrders = [{ ...order, message: undefined }, { ...order, status: 'future-status' }, { ...order, progress: [{ step: 'submitted', status: 'future', at: null }] }];
  try {
    for (const invalid of invalidOrders) {
      globalThis.fetch = async () => reply({ order: invalid, duplicate: false });
      await assert.rejects(cloud0301Api.create({ cdk_code: 'malformed', session: '{"accessToken":"a"}' }), failure => failure instanceof Cloud0301ApiError && failure.code === 'INVALID_RESPONSE' && failure.uncertain);
    }
    globalThis.fetch = async () => reply({ order, duplicate: false });
    await assert.rejects(cloud0301Api.create({ cdk_code: 'identity', session: '{"accessToken":"a"}', client_order_id: 'wrong-client-id' }), failure => failure instanceof Cloud0301ApiError && failure.uncertain);
    for (const invalid of [{ ...verification, cdk_code: 'other' }, { ...verification, uncertain: 'false' }, { ...verification, client_order_id: 1 }, { ...verification, expires_at: undefined }]) {
      globalThis.fetch = async () => reply(invalid);
      await assert.rejects(cloud0301Api.verify('Opaque-Cdk'), failure => failure instanceof Cloud0301ApiError && !failure.uncertain);
    }
    globalThis.fetch = async () => reply({ order });
    await assert.rejects(cloud0301Api.lookupOrder('Opaque-Cdk', 'wrong-order-id'), Cloud0301ApiError);
    await assert.rejects(cloud0301Api.lookupClientOrder('Opaque-Cdk', 'wrong-client-id'), Cloud0301ApiError);
    globalThis.fetch = async () => reply({ orders: [order], not_found: [] });
    await assert.rejects(cloud0301Api.queryOrders({ order_ids: ['other'], cdk_codes: ['Opaque-Cdk'] }), Cloud0301ApiError);
  } finally { globalThis.fetch = original; }
});

test('0301 ambiguous writes preserve bound IDs and delay without automatic retry; explicit tariff refusal stays reusable', async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; return reply({ code: 'request_in_progress', message: '', client_order_id: 'bound-id' }, 409, { 'Retry-After': '7' }); };
  try {
    await assert.rejects(cloud0301Api.create({ cdk_code: 'ambiguous', session: '{"accessToken":"a"}' }), failure => failure instanceof Cloud0301ApiError && failure.uncertain && failure.clientOrderId === 'bound-id' && failure.retryAfter === 7);
    assert.equal(calls, 1);
    globalThis.fetch = async () => { calls++; return reply({ code: 'plan_unavailable', message: '' }, 503); };
    await assert.rejects(cloud0301Api.create({ cdk_code: 'refused', session: '{"accessToken":"a"}' }), failure => failure instanceof Cloud0301ApiError && !failure.uncertain);
    globalThis.fetch = async () => { calls++; throw new Error('network'); };
    await assert.rejects(cloud0301Api.create({ cdk_code: 'network', session: '{"accessToken":"a"}' }), failure => failure instanceof Cloud0301ApiError && failure.uncertain);
    assert.equal(calls, 3);
  } finally { globalThis.fetch = original; }
});

test('0301 session errors distinguish a rejected session from reported expiry and require recovery for uncertain results', async () => {
  const original = globalThis.fetch;
  let writes = 0;
  try {
    for (const code of ['session_invalid', 'session_expired']) {
      for (const scenario of [{ status: 400, uncertain: false }, { status: 502, uncertain: false }, { status: 400, uncertain: true }]) {
        globalThis.fetch = async () => {
          writes++;
          return reply({ code, message: 'Untrusted upstream text with a private token', client_order_id: 'site-bound-session',
            ...(scenario.uncertain ? { uncertain: true } : {}) }, scenario.status);
        };
        const before = writes;
        await assert.rejects(cloud0301Api.create({ cdk_code: 'session-diagnostic', session: '{"accessToken":"a"}' }), failure => {
          assert.ok(failure instanceof Cloud0301ApiError);
          assert.equal(failure.code, code);
          assert.equal(failure.status, scenario.status);
          assert.equal(failure.clientOrderId, 'site-bound-session');
          assert.equal(failure.uncertain, scenario.uncertain || scenario.status >= 500);
          assert.doesNotMatch(failure.message, /Untrusted|private token/);
          if (failure.uncertain) {
            assert.match(failure.message, /Сначала обновите состояние заказа и ключа/);
            assert.doesNotMatch(failure.message, /истек|попробуйте снова/i);
          } else if (code === 'session_invalid') {
            assert.match(failure.message, /не смог подтвердить сессию.*свежую сессию/);
            assert.doesNotMatch(failure.message, /истек/i);
          } else {
            assert.match(failure.message, /Поставщик сообщил.*истекла/);
          }
          return true;
        });
        assert.equal(writes, before + 1);
      }
    }
    assert.doesNotMatch(cloud0301OrderMessage({ ...order, reason_code: 'session_invalid', status: 'failed' }), /истек/i);
  } finally { globalThis.fetch = original; }
});

test('0301 creation waits for a 75-second backend operation and only marks an actual deadline expiry uncertain', async () => {
  const originalFetch = globalThis.fetch;
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const acceleration = 100;
  let latencyMs = 75_000;
  let writes = 0;
  let aborts = 0;
  globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) =>
    originalSetTimeout(callback, (delay ?? 0) / acceleration, ...args)) as typeof setTimeout;
  globalThis.clearTimeout = ((timer: Parameters<typeof clearTimeout>[0]) => originalClearTimeout(timer)) as typeof clearTimeout;
  globalThis.fetch = (path, options) => {
    assert.equal(String(path), '/api/providers/cloud0301/orders');
    assert.equal(options?.method, 'POST');
    writes++;
    return new Promise<Response>((resolve, reject) => {
      const signal = options?.signal;
      const abort = () => {
        aborts++;
        originalClearTimeout(responseTimer);
        reject(new DOMException('Request aborted', 'AbortError'));
      };
      const responseTimer = originalSetTimeout(() => {
        signal?.removeEventListener('abort', abort);
        resolve(reply({ order, duplicate: false }));
      }, latencyMs / acceleration);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    });
  };
  const input = { cdk_code: 'slow-backend-operation', session: '{"accessToken":"a"}' };
  try {
    // A valid backend flow can include preflight reads before its 60-second order submission.
    const result = await cloud0301Api.create(input);
    assert.deepEqual(result, { order, duplicate: false });
    assert.equal(writes, 1);
    assert.equal(aborts, 0);

    latencyMs = 100_000;
    writes = 0;
    await assert.rejects(cloud0301Api.create(input), failure => failure instanceof Cloud0301ApiError
      && failure.code === 'UPSTREAM_TIMEOUT' && failure.uncertain);
    assert.equal(writes, 1);
    assert.equal(aborts, 1);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
});

test('0301 overlapping creation remains blocked while recovery reads are allowed', async () => {
  const original = globalThis.fetch;
  let finish!: (value: Response) => void;
  let writes = 0;
  globalThis.fetch = (path) => {
    if (String(path).endsWith('/cdk/verify')) return Promise.resolve(reply(verification));
    writes++; return new Promise(resolve => { finish = resolve; });
  };
  try {
    const first = cloud0301Api.create({ cdk_code: 'Opaque-Cdk', session: '{"accessToken":"a"}' });
    await cloud0301Api.verify('Opaque-Cdk');
    await assert.rejects(cloud0301Api.create({ cdk_code: 'Opaque-Cdk', session: '{"accessToken":"a"}' }), failure => failure instanceof Cloud0301ApiError && failure.code === 'OPERATION_PENDING');
    finish(reply({ order, duplicate: false })); await first;
    assert.equal(writes, 1);
  } finally { globalThis.fetch = original; }
});
