import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import express from 'express';
import { jzGoogleBaseUrl, registerJzGoogleRoutes, type JzGoogleOptions } from './jzGoogle.js';

const card = 'legacy-google-card';
const accountId = '11111111-2222-4333-8444-555555555555';
const otherAccountId = '22222222-2222-4333-8444-555555555555';
const valid = { code: 0, message: 'success', data: { valid: true, status: 0, statusDesc: 'unused', productId: 'oai.chatgpt.plus' } };
function response(value: unknown, status = 200, headers?: HeadersInit) { return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json', ...headers } }); }
async function fixture(upstreamFetch: typeof fetch) {
  const directory = await mkdtemp(join(tmpdir(), 'jzgoogle-'));
  const options: JzGoogleOptions = { baseUrl: 'https://mock.test/api/v1', storePath: join(directory, 'ledger.json'), upstreamFetch, timeoutMs: 1000, mutationTimeoutMs: 1000 };
  const app = express(); app.use(express.json()); registerJzGoogleRoutes(app, options);
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/providers/jzgoogle`;
  return { options, directory, async request(path: string, body?: unknown, method = 'POST') {
    const res = await fetch(`${base}${path}`, { method, ...(body !== undefined ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
    return { status: res.status, headers: res.headers, body: await res.json() as Record<string, any> };
  }, async close() { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); await rm(directory, { recursive: true, force: true }); } };
}

test('JZ normalizes only supported base URLs', () => {
  assert.equal(jzGoogleBaseUrl(' https://mock.test/ '), 'https://mock.test/api/v1');
  assert.equal(jzGoogleBaseUrl('https://mock.test/api/v1/'), 'https://mock.test/api/v1');
  for (const value of ['disabled', 'https://mock.test/other', 'https://mock.test?token=x', 'https://user:secret@mock.test']) assert.equal(jzGoogleBaseUrl(value), null);
});

test('JZ allowlists request fields and lower hexadecimal account.id before dispatch', async () => {
  let calls = 0;
  const f = await fixture((async () => { calls++; return response(valid); }) as typeof fetch);
  try {
    assert.equal((await f.request('/redeem', { cardKey: card, accountSession: accountId, admin: true })).status, 400);
    assert.equal((await f.request('/redeem', { cardKey: card, accountSession: JSON.stringify({ user: { id: accountId } }) })).status, 400);
    assert.equal((await f.request('/redeem', { cardKey: card, accountSession: 'aaaaaaaa-AAAA-4333-8444-555555555555' })).status, 400);
    assert.equal((await f.request('/cardkey/recycle', { cardKey: card })).status, 400);
    assert.equal((await f.request('/cardkey/cancel-queue', { cardKey: card, confirmed: false })).status, 400);
    assert.equal(calls, 0);
    const state = await f.request('/operations/status', { cardKey: card });
    assert.deepEqual(state.body.data, { operation: null, uncertain: false });
  } finally { await f.close(); }
});

test('JZ server verifies Plus product and trims legacy key without a prefix gate', async () => {
  const calls: { path: string; body: any }[] = [];
  const f = await fixture((async (url, init) => {
    calls.push({ path: new URL(String(url)).pathname, body: JSON.parse(String(init?.body)) });
    return response({ ...valid, data: { ...valid.data, productId: 'oai.chatgpt.pro' } });
  }) as typeof fetch);
  try {
    const result = await f.request('/redeem', { cardKey: `  ${card}  `, accountSession: accountId });
    assert.equal(result.status, 409); assert.equal(result.body.code, 'UNSUPPORTED_PRODUCT');
    assert.deepEqual(calls, [{ path: '/api/v1/verify-cardkey', body: { cardKey: card } }]);
  } finally { await f.close(); }
});

test('JZ writes ahead, preserves uncertainty after unused query, and blocks every replay', async () => {
  let mutations = 0; let checkedWriteAhead = false;
  let storePath = '';
  const f = await fixture((async (url) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith('/verify-cardkey')) return response(valid);
    if (path.endsWith('/cards/query')) return response({ code: 0, message: 'success', data: [{ key: card.toUpperCase(), state: 'unused', channel: 'local', plan_type: 'oai.chatgpt.plus' }] });
    mutations++;
    const stored = JSON.parse(await readFile(storePath, 'utf8'));
    checkedWriteAhead = Object.values(stored.entries).some((entry: any) => entry.phase === 'pending');
    throw new Error('connection lost');
  }) as typeof fetch);
  storePath = f.options.storePath;
  try {
    const first = await f.request('/redeem', { cardKey: card, accountSession: accountId });
    assert.equal(first.status, 502); assert.equal(first.body.uncertain, true); assert.equal(checkedWriteAhead, true);
    assert.equal((await f.request('/cards/query', { keys: [card] })).body.data[0].state, 'unused');
    for (const [path, body] of [['/redeem', { cardKey: card, accountSession: otherAccountId }], ['/cardkey/recycle', { cardKey: card, confirmed: true }], ['/cardkey/cancel-queue', { cardKey: card, confirmed: true }]] as const) {
      const retry = await f.request(path, body); assert.equal(retry.status, 409); assert.equal(retry.body.uncertain, true);
    }
    assert.equal(mutations, 1);
    const stored = await readFile(storePath, 'utf8'); assert.equal(stored.includes(card), false); assert.equal(stored.includes('accountSession'), false);
    assert.equal((await stat(storePath)).mode & 0o777, 0o600);
  } finally { await f.close(); }
});

test('JZ override requires real 60804 and binds the same session and account', async () => {
  let mutations = 0;
  const session = JSON.stringify({ account: { id: accountId, planType: 'plus' }, accessToken: 'private-session-token', user: { email: 'customer@example.com' } });
  const f = await fixture((async (url, init) => {
    if (String(url).endsWith('/verify-cardkey')) return response(valid);
    mutations++;
    const body = JSON.parse(String(init?.body));
    assert.equal(body.accountSession, session);
    return mutations === 1 ? response({ code: 60804, message: 'private-session-token', data: { success: false, requireConfirm: true, currentPlan: 'plus', accessToken: 'private-session-token' } })
      : response({ code: 0, message: 'success', data: { success: true, recordId: 123, expiresDate: null, accessToken: 'private-session-token' } });
  }) as typeof fetch);
  try {
    assert.equal((await f.request('/redeem', { cardKey: card, accountSession: session, confirmOverride: true })).body.code, 'CONFIRMATION_NOT_AUTHORIZED');
    const warning = await f.request('/redeem', { cardKey: card, accountSession: session });
    assert.equal(warning.body.code, 60804); assert.equal(JSON.stringify(warning.body).includes('private-session-token'), false);
    assert.equal((await f.request('/redeem', { cardKey: card, accountSession: accountId, confirmOverride: true })).body.code, 'CONFIRMATION_NOT_AUTHORIZED');
    assert.equal((await f.request('/redeem', { cardKey: card, accountSession: session, confirmOverride: true })).body.data.success, true);
    assert.equal(mutations, 2);
    assert.equal((await readFile(f.options.storePath, 'utf8')).includes('private-session-token'), false);
    assert.equal((await f.request('/redeem', { cardKey: card, accountSession: session, confirmOverride: true })).status, 409);
  } finally { await f.close(); }
});

test('JZ replacement is durable before response and recoverable with old key', async () => {
  let replacements = 0;
  const f = await fixture((async (url, init) => {
    if (String(url).endsWith('/verify-cardkey')) return response(valid);
    replacements++; assert.deepEqual(JSON.parse(String(init?.body)), { cardKey: card });
    return response({ code: 0, message: 'success', data: { newCardKey: 'JZGOOGPLUS-NEW1234567' } });
  }) as typeof fetch);
  try {
    const result = await f.request('/cardkey/recycle', { cardKey: card, confirmed: true });
    assert.equal(result.body.data.newCardKey, 'JZGOOGPLUS-NEW1234567');
    assert.equal((await readFile(f.options.storePath, 'utf8')).includes('JZGOOGPLUS-NEW1234567'), true);
    assert.deepEqual((await f.request('/cardkey/recycle-result', { cardKey: card })).body.data, result.body.data);
    assert.equal((await f.request('/cardkey/recycle-result', { cardKey: 'wrong-key' })).status, 404);
    assert.equal((await f.request('/cardkey/recycle', { cardKey: card, confirmed: true })).status, 409);
    assert.equal(replacements, 1);
  } finally { await f.close(); }
});

test('JZ inventory shares 30 second cache and detail queries batch and cache for 20 seconds', async () => {
  let inventoryCalls = 0; let detailCalls = 0;
  const f = await fixture((async (url, init) => {
    if (String(url).endsWith('/inventory-status')) { inventoryCalls++; return response({ code: 0, message: 'success', data: { plusAvailable: 1, maintenance: false } }, 200, { 'X-Trace-Id': 'trace-123' }); }
    detailCalls++;
    const keys = JSON.parse(String(init?.body)).keys as string[];
    return response({ code: 0, message: 'success', data: keys.map(key => ({ key: key.toUpperCase(), state: 'unused', channel: 'local', plan_type: 'oai.chatgpt.plus' })) });
  }) as typeof fetch);
  try {
    const inventories = await Promise.all([f.request('/inventory-status', undefined, 'GET'), f.request('/inventory-status', undefined, 'GET')]);
    assert.equal(inventoryCalls, 1); assert.equal(inventories[0].headers.get('x-trace-id'), 'trace-123');
    const reads = await Promise.all([f.request('/cards/query', { keys: ['legacy-one'] }), f.request('/cards/query', { keys: ['legacy-two'] })]);
    assert.equal(detailCalls, 1); assert.equal(reads[0].body.data[0].key, 'LEGACY-ONE'); assert.equal(reads[1].body.data[0].key, 'LEGACY-TWO');
    await f.request('/cards/query', { keys: ['legacy-one', 'legacy-two'] }); assert.equal(detailCalls, 1);
  } finally { await f.close(); }
});

test('JZ cancellation verifies status 3 and forwards only credential', async () => {
  const calls: string[] = [];
  const f = await fixture((async (url, init) => {
    calls.push(new URL(String(url)).pathname);
    if (String(url).endsWith('/verify-cardkey')) return response({ ...valid, data: { ...valid.data, status: 3, valid: false } });
    assert.deepEqual(JSON.parse(String(init?.body)), { cardKey: card });
    return response({ code: 0, message: 'success', data: { cancelled: true } });
  }) as typeof fetch);
  try {
    assert.equal((await f.request('/cardkey/cancel-queue', { cardKey: card, confirmed: true })).body.data.cancelled, true);
    assert.deepEqual(calls, ['/api/v1/verify-cardkey', '/api/v1/cardkey/cancel-queue']);
  } finally { await f.close(); }
});

test('JZ keeps safe bounded supplier business reasons separately from localized error and status messages', async () => {
  let diagnostic = 'Регион аккаунта не поддерживается. Обратитесь к продавцу.';
  const f = await fixture(async (url, init) => {
    if (String(url).endsWith('/verify-cardkey')) {
      const requested = JSON.parse(String(init?.body)).cardKey;
      return response({ ...valid, data: { ...valid.data, status: requested === 'status-one-card' ? 1 : 0, message: diagnostic } });
    }
    return response({ code: 40000, message: diagnostic, data: null });
  });
  try {
    const failure = await f.request('/redeem', { cardKey: card, accountSession: accountId });
    assert.equal(failure.body.code, 40000);
    assert.equal(failure.body.providerMessage, diagnostic);
    assert.notEqual(failure.body.message, diagnostic);
    const verification = await f.request('/verify-cardkey', { cardKey: 'status-one-card' });
    assert.equal(verification.body.data.statusDesc, 'Привязан или заблокирован');
    assert.equal(verification.body.data.message, diagnostic);
    diagnostic = 'Поставщик временно проводит технические работы. '.repeat(20);
    const bounded = await f.request('/verify-cardkey', { cardKey: 'status-one-card' });
    assert.equal(bounded.body.data.message, diagnostic.slice(0, 500).trimEnd());
  } finally { await f.close(); }
});

test('JZ drops credential echoes in business diagnostics and trace headers on valid and malformed replies', async t => {
  const session = JSON.stringify({ account: { id: accountId }, credentials: { value: 'sensitive-value' }, authentication: 'another-private-value', tokens: ['nested-private-value'] });
  const diagnostics = [session, 'Ошибка: sensitive-value.', 'Ошибка: another-private-value.', 'Ошибка: nested-private-value.',
    'Authorization: Bearer abc.def.ghi', 'accessToken=anything', '<script>private</script>', 'eyJhbGciOiJIUzI1NiJ9.eyJzZWNyZXQiOiJ4In0.signature'];
  for (const diagnostic of diagnostics) {
    await t.test(diagnostic.slice(0, 30), async () => {
      const f = await fixture(async url => String(url).endsWith('/verify-cardkey') ? response(valid)
        : response({ code: 40000, message: diagnostic, data: null }, 200, { 'X-Trace-Id': 'sensitive-value' }));
      try {
        const result = await f.request('/redeem', { cardKey: card, accountSession: session });
        assert.equal(result.body.code, 40000);
        assert.equal(result.body.providerMessage, undefined);
        assert.equal(result.headers.get('x-trace-id'), null);
        assert.doesNotMatch(JSON.stringify(result.body), /sensitive-value|another-private-value|nested-private-value/);
      } finally { await f.close(); }
    });
  }
  for (const malformed of [false, true]) {
    for (const trace of ['safe.trace:123', card, 'nested-private-value']) {
      const f = await fixture(async url => String(url).endsWith('/verify-cardkey') ? response(valid)
        : malformed ? new Response('<html>unavailable</html>', { headers: { 'X-Trace-Id': trace } })
          : response({ code: 40000, message: 'Регион не поддерживается.', data: null }, 200, { 'X-Trace-Id': trace }));
      try {
        const result = await f.request('/redeem', { cardKey: card, accountSession: session });
        assert.equal(result.status, malformed ? 502 : 200);
        assert.equal(result.headers.get('x-trace-id'), trace === 'safe.trace:123' ? trace : null);
        if (malformed) assert.equal(result.body.uncertain, true);
      } finally { await f.close(); }
    }
  }
});
