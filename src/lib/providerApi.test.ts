import test from 'node:test';
import assert from 'node:assert/strict';
import { confirmRedeemCard, getRedeemOperationRevision, providerMessage, redeemApi, RedeemApiError } from './providerApi';
import { canActivate, needsPolling, redeemStatus, type RedeemCard } from './providerTypes';

const card = (key: string, extra: Partial<RedeemCard> = {}): RedeemCard => ({
  cdkey: key, app: 'gpt', gift_name: 'GPT Pro 10x', service_product: '',
  use_status: 0, status_code: 'activation.ready', account: '', completed_at: '',
  in_cooldown: false, cooldown_remaining: 0, ...extra,
});
const reply = (data: unknown, code = 'activation.ready', success = true) => new Response(JSON.stringify({ success, code, msg: 'success', data }), {
  headers: { 'Content-Type': 'application/json', 'X-Request-ID': '0123456789abcdef0123456789abcdef' },
});

test('cooldown including unknown zero stays locked; completion time never turns processing into success', () => {
  assert.equal(canActivate(card('k')), true);
  const cooldown = card('k', { in_cooldown: true, cooldown_remaining: 0 });
  assert.equal(canActivate(cooldown), false);
  assert.equal(redeemStatus(cooldown), 'activation.cooldown');
  assert.equal(needsPolling(cooldown), true);
  const processing = card('k', { use_status: -1, status_code: 'activation.processing', completed_at: '2026-10-03T12:00:00Z' });
  assert.equal(canActivate(processing), false);
  assert.equal(needsPolling(processing), true);
  const unverified = card('k', { use_status: 1, status_code: 'activation.verify_failed' });
  assert.equal(canActivate(unverified), false);
  assert.equal(needsPolling(unverified), false);
  assert.equal(canActivate(card('k', { status_code: 'provider.uncredited' })), false);
  assert.equal(redeemStatus(card('k', { use_status: 1, status_code: undefined })), 'activation.completed');
});

test('new client preserves opaque keys, original envelopes and tracing; never adds a platform or falls back', async () => {
  const original = globalThis.fetch;
  const calls: { path: string; body: unknown }[] = [];
  globalThis.fetch = async (path, options) => {
    calls.push({ path: String(path), body: JSON.parse(String(options?.body)) });
    return reply(card('client-AbC-12', { use_status: -1, status_code: 'activation.processing' }), 'activation.processing', false);
  };
  try {
    const response = await redeemApi.activate('client-AbC-12', { session_info: '{"account":{"id":"test"}}' });
    assert.equal(response.success, false);
    assert.equal(response.code, 'activation.processing');
    assert.equal(response.requestId, '0123456789abcdef0123456789abcdef');
    assert.deepEqual(calls, [{ path: '/api/providers/redeemgpt/activate', body: { cdkey: 'client-AbC-12', session_info: '{"account":{"id":"test"}}' } }]);
    await assert.rejects(redeemApi.activate('client-AbC-12', { uid: 'u' }), error => error instanceof RedeemApiError && error.code === 'OPERATION_UNCERTAIN');
    assert.equal(calls.length, 1);
    // The common supplier resolver also performs an authoritative read-only check.
    confirmRedeemCard('client-AbC-12');
    await redeemApi.activate('client-AbC-12', { uid: 'u' });
    assert.equal(calls.length, 2);
  } finally { globalThis.fetch = original; }
});

test('overlapping mutation cannot be unlocked by a concurrent check; network error needs a fresh check', async () => {
  const original = globalThis.fetch;
  let rejectMutation!: (cause: Error) => void;
  let sent = 0;
  globalThis.fetch = (path) => {
    if (String(path).endsWith('/check')) return Promise.resolve(reply(card('client-concurrent')));
    sent++;
    return new Promise((_resolve, reject) => { rejectMutation = reject; });
  };
  try {
    const first = redeemApi.activate('client-concurrent', { uid: 'u' });
    await redeemApi.check('client-concurrent');
    confirmRedeemCard('client-concurrent');
    await assert.rejects(redeemApi.activate('client-concurrent', { uid: 'u' }), error => error instanceof RedeemApiError && error.code === 'OPERATION_PENDING');
    assert.equal(sent, 1);
    rejectMutation(new Error('connection lost'));
    await assert.rejects(first, error => error instanceof RedeemApiError && error.uncertain);
    await assert.rejects(redeemApi.activate('client-concurrent', { uid: 'u' }), error => error instanceof RedeemApiError && error.code === 'OPERATION_UNCERTAIN');
    await redeemApi.check('client-concurrent');
    globalThis.fetch = async () => reply(card('client-concurrent', { use_status: 1 }), 'activation.completed');
    assert.equal((await redeemApi.activate('client-concurrent', { uid: 'u' })).success, true);
  } finally { globalThis.fetch = original; }
});

test('operation identity preserves CDKEY case and failed account validation permits corrected input', async () => {
  const original = globalThis.fetch;
  const keys: string[] = [];
  globalThis.fetch = async (_path, options) => {
    keys.push(JSON.parse(String(options?.body)).cdkey);
    return reply('', 'account.session_invalid', false);
  };
  try {
    await redeemApi.activate('client-Case', { session_info: 'bad' });
    await redeemApi.activate('client-case', { session_info: 'bad' });
    await redeemApi.activate('client-Case', { uid: 'corrected' });
    assert.deepEqual(keys, ['client-Case', 'client-case', 'client-Case']);
  } finally { globalThis.fetch = original; }
});

test('HTTP and invalid JSON errors retain request ID and uncertain mutation state', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response('<html>Gateway timeout</html>', {
    status: 504, headers: { 'X-Request-ID': '0123456789abcdef0123456789abcdef' },
  });
  try {
    await assert.rejects(redeemApi.activate('client-html', { uid: 'u' }), error => error instanceof RedeemApiError && error.uncertain && error.requestId === '0123456789abcdef0123456789abcdef');
    globalThis.fetch = async () => reply('', 'cdk.not_found', false);
    await assert.rejects(redeemApi.check('client-missing'), error => error instanceof RedeemApiError && error.code === 'cdk.not_found' && !error.uncertain);
  } finally { globalThis.fetch = original; }
});

test('Redeem configuration refusal permits a corrected configuration without an uncertain lock', async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return calls === 1 ? new Response(JSON.stringify({ code: 'NOT_CONFIGURED', msg: 'not configured', data: null }), { status: 503 })
      : reply('', 'account.session_invalid', false);
  };
  try {
    await assert.rejects(redeemApi.activate('redeem-configured-later', { uid: 'u' }), error => error instanceof RedeemApiError && !error.uncertain);
    assert.equal((await redeemApi.activate('redeem-configured-later', { uid: 'u' })).code, 'account.session_invalid');
    assert.equal(calls, 2);
  } finally { globalThis.fetch = original; }
});

test('unknown provider message codes remain strings and use the supplier message', () => {
  for (const code of ['__proto__', 'constructor', 'toString']) assert.equal(providerMessage(code, 'supplier text'), 'supplier text');
});

test('a check initiated before activation cannot reconcile its later uncertain outcome', async () => {
  const original = globalThis.fetch;
  let resolveCheck!: (response: Response) => void;
  let activations = 0;
  const key = 'stale-check-activation';
  const before = getRedeemOperationRevision(key);
  globalThis.fetch = path => {
    if (String(path).endsWith('/check')) return new Promise(resolve => { resolveCheck = resolve; });
    activations += 1;
    return Promise.reject(new Error('response lost'));
  };
  try {
    const staleCheck = redeemApi.check(key);
    await assert.rejects(redeemApi.activate(key, { uid: 'u' }), error => error instanceof RedeemApiError && error.uncertain);
    resolveCheck(reply(card(key)));
    await staleCheck;
    confirmRedeemCard(key, before);
    await assert.rejects(redeemApi.activate(key, { uid: 'u' }), error => error instanceof RedeemApiError && error.code === 'OPERATION_UNCERTAIN');
    assert.equal(activations, 1);
    globalThis.fetch = async () => reply(card(key));
    await redeemApi.check(key);
    globalThis.fetch = async () => reply('', 'account.session_invalid', false);
    await redeemApi.activate(key, { session_info: 'corrected' });
  } finally { globalThis.fetch = original; }
});

for (const code of ['account.bind_error', 'server.internal_error', 'provider.temporary_error', 'unknown.new_error']) {
  test(`${code} requires an authoritative check before activation retry`, async () => {
    const original = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async () => { calls += 1; return reply('', code, false); };
    try {
      await redeemApi.activate(`uncertain-${code}`, { uid: 'u' });
      await assert.rejects(redeemApi.activate(`uncertain-${code}`, { uid: 'u' }), error => error instanceof RedeemApiError && error.code === 'OPERATION_UNCERTAIN');
      assert.equal(calls, 1);
    } finally { globalThis.fetch = original; }
  });
}

test('processing in data.status_code remains guarded when the top-level code is omitted', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ success: false, msg: 'processing', data: { status_code: 'activation.processing', use_status: -1 } }));
  try {
    await redeemApi.activate('nested-processing', { uid: 'u' });
    await assert.rejects(redeemApi.activate('nested-processing', { uid: 'u' }), error => error instanceof RedeemApiError && error.code === 'OPERATION_UNCERTAIN');
  } finally { globalThis.fetch = original; }
});

test('Redeem throttling preserves the supplier wait interval and does not mark a refused activation uncertain', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ success: false, code: 'rate_limited', msg: 'wait', data: '' }), {
    status: 429, headers: { 'Retry-After': '12', 'X-Request-ID': '0123456789abcdef0123456789abcdef' },
  });
  try {
    await assert.rejects(redeemApi.check('rate-limited-check'), cause => cause instanceof RedeemApiError && cause.retryAfter === 12 && !cause.uncertain);
    await assert.rejects(redeemApi.activate('rate-limited-activation', { uid: 'u' }), cause => cause instanceof RedeemApiError && cause.retryAfter === 12 && !cause.uncertain);
  } finally { globalThis.fetch = original; }
});

test('a check started during activation cannot clear its outcome after activation settles', async () => {
  const original = globalThis.fetch;
  let resolveCheck!: (response: Response) => void;
  let rejectActivation!: (cause: Error) => void;
  const key = 'read-during-activation';
  globalThis.fetch = path => String(path).endsWith('/check')
    ? new Promise(resolve => { resolveCheck = resolve; })
    : new Promise((_resolve, reject) => { rejectActivation = reject; });
  try {
    const activation = redeemApi.activate(key, { uid: 'u' });
    const check = redeemApi.check(key);
    rejectActivation(new Error('lost response'));
    await assert.rejects(activation);
    resolveCheck(reply(card(key)));
    await check;
    await assert.rejects(redeemApi.activate(key, { uid: 'u' }), cause => cause instanceof RedeemApiError && cause.code === 'OPERATION_UNCERTAIN');
  } finally { globalThis.fetch = original; }
});
