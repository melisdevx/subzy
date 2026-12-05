import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { createApp } from './app.js';

const accountId = '11111111-2222-4333-8444-555555555555';
const otherAccountId = '22222222-2222-4333-8444-555555555555';
const cardKey = 'legacy-safety-card';
const verified = { code: 0, message: 'success', data: { valid: true, status: 0, productId: 'oai.chatgpt.plus' } };
const success = { code: 0, message: 'success', data: { success: true, recordId: 123, expiresDate: null } };
const json = (value: unknown, status = 200, headers?: HeadersInit) => new Response(JSON.stringify(value), {
  status, headers: { 'Content-Type': 'application/json', ...headers },
});

async function fixture(t: TestContext, upstream: typeof fetch, timeoutMs = 1_000) {
  const directory = await mkdtemp(join(tmpdir(), 'jz-safety-'));
  const storePath = join(directory, 'ledger.json');
  const server = createServer(createApp({
    env: { API_BASE_URL: '', REDEEMGPT_API_BASE_URL: 'disabled', EXCHANGE_API_BASE_URL: 'disabled',
      CLOUD0301_API_BASE_URL: 'disabled', JZ_GOOGLE_API_BASE_URL: 'https://mock.jz.invalid', JZ_GOOGLE_STORE_PATH: storePath },
    fetch: upstream, timeoutMs,
  }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}/api/providers/jzgoogle`;
  async function request(path: string, body?: unknown, raw?: string) {
    const response = await fetch(`${base}${path}`, { method: body === undefined && raw === undefined ? 'GET' : 'POST',
      ...(body !== undefined || raw !== undefined ? { headers: { 'Content-Type': 'application/json' }, body: raw ?? JSON.stringify(body) } : {}) });
    return { status: response.status, headers: response.headers, body: await response.json() as Record<string, any> };
  }
  return { request, storePath };
}

test('JZ real app parser accepts a 1,000,000-byte session and rejects oversized or malformed requests before dispatch', async t => {
  let calls = 0;
  let submittedSession: unknown;
  const f = await fixture(t, async (url, init) => {
    calls++;
    if (String(url).endsWith('/verify-cardkey')) return json(verified);
    submittedSession = JSON.parse(String(init?.body)).accountSession;
    return json(success);
  });
  const empty = JSON.stringify({ account: { id: accountId }, padding: '' });
  const session = JSON.stringify({ account: { id: accountId }, padding: 'x'.repeat(1_000_000 - Buffer.byteLength(empty)) });
  assert.equal(Buffer.byteLength(session), 1_000_000);
  assert.equal((await f.request('/redeem', { cardKey, accountSession: session })).status, 200);
  assert.equal(submittedSession, session);
  assert.equal((await f.request('/redeem', { cardKey: 'oversized', accountSession: `${session} ` })).status, 400);
  const tooLarge = await f.request('/redeem', { cardKey, accountSession: 'x'.repeat(1_048_576) });
  assert.equal(tooLarge.status, 413);
  assert.deepEqual(Object.keys(tooLarge.body).sort(), ['code', 'data', 'message']);
  const malformed = await f.request('/redeem', undefined, '{"accountSession":"secret-session",');
  assert.equal(malformed.status, 400);
  assert.equal(JSON.stringify(malformed.body).includes('secret-session'), false);
  assert.equal(calls, 2);
});

test('JZ inconsistent statuses and unsupported products cannot dispatch destructive operations', async t => {
  let check = verified.data;
  let checks = 0;
  let mutations = 0;
  const f = await fixture(t, async url => {
    if (String(url).endsWith('/verify-cardkey')) { checks++; return json({ ...verified, data: check }); }
    mutations++; return json(success);
  });
  const cases = [
    ['/redeem', { valid: true, status: 1 }, 'CARD_NOT_UNUSED'],
    ['/redeem', { valid: true, status: 2 }, 'CARD_NOT_UNUSED'],
    ['/redeem', { valid: true, status: 3 }, 'CARD_NOT_UNUSED'],
    ['/redeem', { valid: true, status: 4 }, 'CARD_NOT_UNUSED'],
    ['/redeem', { valid: false, status: 0 }, 'CARD_NOT_UNUSED'],
    ['/cardkey/recycle', { valid: true, status: 1 }, 'RECYCLE_NOT_ALLOWED'],
    ['/cardkey/cancel-queue', { valid: true, status: 0 }, 'CARD_NOT_QUEUED'],
    ['/redeem', { valid: true, status: 0, productId: 'oai.chatgpt.pro' }, 'UNSUPPORTED_PRODUCT'],
  ] as const;
  for (const [path, data, code] of cases) {
    check = { ...verified.data, ...data };
    const result = await f.request(path, path === '/redeem' ? { cardKey, accountSession: accountId } : { cardKey, confirmed: true });
    assert.equal(result.status, 409);
    assert.equal(result.body.code, code);
  }
  assert.equal(checks, cases.length);
  assert.equal(mutations, 0);
  assert.deepEqual((await f.request('/operations/status', { cardKey })).body.data, { operation: null, uncertain: false });
});

test('JZ concurrent redeem, recycle, and cancellation share the case-insensitive card lock', async t => {
  let entered!: () => void;
  let release!: () => void;
  const dispatched = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  let checks = 0;
  let mutations = 0;
  const f = await fixture(t, async url => {
    if (String(url).endsWith('/verify-cardkey')) { checks++; return json(verified); }
    mutations++; entered(); await held; return json(success);
  });
  const first = f.request('/redeem', { cardKey, accountSession: accountId });
  try {
    await dispatched;
    const competitors = await Promise.all(['/cardkey/recycle', '/cardkey/cancel-queue'].map(path =>
      f.request(path, { cardKey: ` ${cardKey.toUpperCase()} `, confirmed: true })));
    for (const result of competitors) {
      assert.equal(result.status, 409);
      assert.equal(result.body.code, 'REQUEST_IN_PROGRESS');
      assert.equal(result.body.uncertain, true);
    }
  } finally { release(); }
  assert.equal((await first).body.data.success, true);
  assert.equal(checks, 1);
  assert.equal(mutations, 1);
});

test('JZ malformed JSON and HTTP 5xx mutations remain uncertain and cannot replay', async t => {
  const cases = [
    { name: 'malformed', response: () => new Response('<html>private-upstream-secret</html>'), status: 502, code: 'UPSTREAM_INVALID_RESPONSE' },
    { name: 'five-hundred', response: () => json({ code: 50000, message: 'private-upstream-secret', data: {} }, 500), status: 500, code: 50000 },
    { name: 'false-success', response: () => json(success, 503), status: 502, code: 'UPSTREAM_INVALID_RESPONSE' },
  ];
  for (const entry of cases) {
    await t.test(entry.name, async child => {
      let mutations = 0;
      const f = await fixture(child, async url => {
        if (String(url).endsWith('/verify-cardkey')) return json(verified);
        mutations++; return entry.response();
      });
      const result = await f.request('/redeem', { cardKey, accountSession: accountId });
      assert.equal(result.status, entry.status);
      assert.equal(result.body.code, entry.code);
      assert.equal(result.body.uncertain, true);
      assert.equal(JSON.stringify(result.body).includes('private-upstream-secret'), false);
      const retry = await f.request('/cardkey/recycle', { cardKey, confirmed: true });
      assert.equal(retry.status, 409);
      assert.equal(retry.body.code, 'MUTATION_UNCERTAIN');
      assert.equal(mutations, 1);
    });
  }
});

test('JZ timeout uncertainty survives a fresh Node process and blocks every mutation kind', async t => {
  let aborted = false;
  const f = await fixture(t, async (url, init) => {
    if (String(url).endsWith('/verify-cardkey')) return json(verified);
    return new Promise<Response>((_resolve, reject) => {
      const abort = () => { aborted = true; reject(new Error('request aborted')); };
      if (init?.signal?.aborted) abort();
      else init?.signal?.addEventListener('abort', abort, { once: true });
    });
  }, 35);
  const result = await f.request('/redeem', { cardKey, accountSession: accountId });
  assert.equal(result.status, 504);
  assert.equal(result.body.code, 'UPSTREAM_TIMEOUT');
  assert.equal(result.body.uncertain, true);
  assert.equal(aborted, true);
  const script = `
    import { once } from 'node:events';
    import { createServer } from 'node:http';
    import { createApp } from './server/app.ts';
    let calls = 0;
    const app = createApp({ env: { REDEEMGPT_API_BASE_URL: 'disabled', CLOUD0301_API_BASE_URL: 'disabled',
      JZ_GOOGLE_API_BASE_URL: 'https://mock.jz.invalid', JZ_GOOGLE_STORE_PATH: process.env.JZ_SAFETY_STORE },
      fetch: async () => { calls++; throw new Error('Unexpected upstream call'); } });
    const server = createServer(app); server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port + '/api/providers/jzgoogle';
    const results = [];
    try {
      for (const [path, body] of [
        ['/redeem', { cardKey: '${cardKey}', accountSession: '${otherAccountId}' }],
        ['/cardkey/recycle', { cardKey: '${cardKey}', confirmed: true }],
        ['/cardkey/cancel-queue', { cardKey: '${cardKey}', confirmed: true }],
      ]) {
        const res = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        results.push({ status: res.status, body: await res.json() });
      }
      process.stdout.write(JSON.stringify({ calls, results }));
    } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  `;
  const child = await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: process.cwd(), env: { ...process.env, JZ_SAFETY_STORE: f.storePath }, timeout: 8_000, maxBuffer: 64 * 1024,
  });
  const restarted = JSON.parse(child.stdout);
  assert.equal(restarted.calls, 0);
  for (const replay of restarted.results) {
    assert.equal(replay.status, 409);
    assert.equal(replay.body.code, 'MUTATION_UNCERTAIN');
    assert.equal(replay.body.uncertain, true);
  }
});

test('JZ subscription confirmation binds exact session bytes and cannot authorize another card or mutation', async t => {
  let mutations = 0;
  const f = await fixture(t, async url => {
    if (String(url).endsWith('/verify-cardkey')) return json(verified);
    mutations++;
    return json({ code: 60804, message: 'subscription', data: { success: false, requireConfirm: true, currentPlan: 'plus' } });
  });
  const session = JSON.stringify({ account: { id: accountId }, accessToken: 'exact-session-token' });
  assert.equal((await f.request('/redeem', { cardKey, accountSession: session })).body.code, 60804);
  const changedSession = JSON.stringify(JSON.parse(session), null, 2);
  assert.equal((await f.request('/redeem', { cardKey, accountSession: changedSession, confirmOverride: true })).body.code, 'CONFIRMATION_NOT_AUTHORIZED');
  assert.equal((await f.request('/redeem', { cardKey: 'another-card', accountSession: session, confirmOverride: true })).body.code, 'CONFIRMATION_NOT_AUTHORIZED');
  assert.equal((await f.request('/cardkey/recycle', { cardKey, confirmed: true })).body.code, 'CONFIRMATION_TARGET_MISMATCH');
  assert.equal((await f.request('/redeem', { cardKey, accountSession: session })).body.code, 60804);
  assert.equal(mutations, 1);
  assert.equal((await readFile(f.storePath, 'utf8')).includes('exact-session-token'), false);
});

test('JZ malformed subscription warnings never create permission to override', async t => {
  let mutations = 0;
  const f = await fixture(t, async url => {
    if (String(url).endsWith('/verify-cardkey')) return json(verified);
    mutations++; return json({ code: 60804, message: 'subscription', data: { success: false, requireConfirm: false } });
  });
  const result = await f.request('/redeem', { cardKey, accountSession: accountId });
  assert.equal(result.body.uncertain, true);
  assert.equal(result.body.data, null);
  assert.equal((await f.request('/redeem', { cardKey, accountSession: accountId, confirmOverride: true })).body.code, 'MUTATION_UNCERTAIN');
  assert.equal(mutations, 1);
});

test('JZ public responses allowlist fields, replace supplier messages, and reject unsafe trace headers', async t => {
  const secret = 'private-upstream-secret';
  const f = await fixture(t, async url => {
    if (String(url).endsWith('/inventory-status')) return json({ code: 0, message: secret,
      data: { plusAvailable: 4, maintenance: false, accessToken: secret, internal: { password: secret } } }, 200, { 'X-Trace-Id': 'unsafe trace value' });
    if (String(url).endsWith('/verify-cardkey')) return json({ ...verified, message: secret,
      data: { ...verified.data, statusDesc: secret, message: secret, accessToken: secret } });
    return json({ code: 0, message: secret, data: [{ key: cardKey, state: 'used', channel: 'local',
      account_id: accountId, email: 'customer@example.com', used_at: '2026-10-21T01:00:00Z', session: secret }] });
  });
  const inventory = await f.request('/inventory-status');
  assert.deepEqual(inventory.body.data, { plusAvailable: 4, maintenance: false });
  assert.equal(inventory.headers.get('x-trace-id'), null);
  const verify = await f.request('/verify-cardkey', { cardKey });
  assert.equal(verify.body.data.statusDesc, 'Не использован');
  const details = await f.request('/cards/query', { keys: [cardKey] });
  assert.equal(details.body.data[0].account_id, accountId);
  for (const result of [inventory, verify, details]) {
    assert.equal(JSON.stringify(result.body).includes(secret), false);
    assert.equal(result.headers.get('cache-control'), 'no-store');
    assert.equal(result.headers.get('x-powered-by'), null);
  }
});

test('JZ detail and batch queries reject missing, duplicate, and unrelated card identities', async t => {
  const cases: Record<string, unknown>[][] = [[], [{ key: 'unrelated', state: 'unused' }], [{ state: 'unused' }],
    [{ key: cardKey, state: 'unused' }, { key: cardKey.toUpperCase(), state: 'used' }]];
  for (const rows of cases) {
    await t.test(JSON.stringify(rows), async child => {
      const f = await fixture(child, async url => json({ code: 0, message: 'success', data: String(url).endsWith('/cardkey/batch-status')
        ? rows.map(row => ({ cardKey: row.key, valid: true, status: 0 })) : rows }));
      const details = await f.request('/cards/query', { keys: [cardKey] });
      assert.equal(details.status, 502);
      assert.equal(details.body.code, 'UPSTREAM_INVALID_RESPONSE');
      const batch = await f.request('/cardkey/batch-status', { cardKeys: [cardKey] });
      assert.equal(batch.status, 502);
      assert.equal(batch.body.code, 'UPSTREAM_INVALID_RESPONSE');
    });
  }
});

test('JZ used details with missing or different account identities never resolve an uncertain mutation', async t => {
  let mutations = 0;
  const keys = ['missing-identity-card', 'different-identity-card'];
  const f = await fixture(t, async url => {
    if (String(url).endsWith('/verify-cardkey')) return json(verified);
    if (String(url).endsWith('/cards/query')) return json({ code: 0, message: 'success', data: [
      { key: keys[0], state: 'used', channel: 'local' },
      { key: keys[1], state: 'used', channel: 'local', account_id: otherAccountId },
    ] });
    mutations++; throw new Error('response lost');
  });
  for (const key of keys) assert.equal((await f.request('/redeem', { cardKey: key, accountSession: accountId })).body.uncertain, true);
  const details = await f.request('/cards/query', { keys });
  assert.equal(details.status, 200);
  assert.equal(details.body.data[0].account_id, undefined);
  assert.equal(details.body.data[1].account_id, otherAccountId);
  for (const key of keys) {
    const state = await f.request('/operations/status', { cardKey: key });
    assert.equal(state.body.data.operation.phase, 'uncertain');
    assert.equal(state.body.data.uncertain, true);
    assert.equal((await f.request('/redeem', { cardKey: key, accountSession: otherAccountId })).body.code, 'MUTATION_UNCERTAIN');
  }
  assert.equal(mutations, 2);
});

test('JZ verification quota is shared between app instances using the same upstream transport', async t => {
  let calls = 0;
  const transport: typeof fetch = async () => { calls++; return json(verified); };
  const first = await fixture(t, transport);
  const second = await fixture(t, transport);
  for (let index = 0; index < 10; index++) {
    assert.equal((await (index % 2 ? first : second).request('/verify-cardkey', { cardKey: `card-${index}` })).status, 200);
  }
  const limited = await second.request('/verify-cardkey', { cardKey: 'eleventh-card' });
  assert.equal(limited.status, 429);
  assert.equal(limited.body.code, 'RATE_LIMITED');
  assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  assert.equal(calls, 10);
});

test('JZ upstream 429 cooldown blocks new dispatch and records both sent and unsent attempts as rejected', async t => {
  let mutations = 0;
  const f = await fixture(t, async url => {
    if (String(url).endsWith('/verify-cardkey')) return json(verified);
    mutations++; return json({ code: 42900, message: 'limit', data: null }, 429, { 'Retry-After': '60' });
  });
  const sent = await f.request('/redeem', { cardKey, accountSession: accountId });
  assert.equal(sent.body.uncertain, undefined);
  assert.equal((await f.request('/operations/status', { cardKey })).body.data.operation.phase, 'rejected');
  const unsent = await f.request('/redeem', { cardKey: 'second-card', accountSession: accountId });
  assert.equal(unsent.status, 429);
  assert.equal(unsent.body.code, 'RATE_LIMITED');
  assert.equal(unsent.body.uncertain, undefined);
  const state = await f.request('/operations/status', { cardKey: 'second-card' });
  assert.equal(state.body.data.operation.phase, 'rejected');
  assert.equal(state.body.data.uncertain, false);
  assert.equal(mutations, 1);
});

test('JZ every HTTP 429 mutation rejects authoritatively and permits an explicit retry after cooldown', async t => {
  const cases = [
    { name: 'html', response: () => new Response('<html>private-upstream-secret</html>', { status: 429 }), code: 429, wait: 60 },
    { name: 'json', response: () => json({ code: 42900, message: 'limit', data: null }, 429, { 'Retry-After': '3' }), code: 42900, wait: 3 },
    { name: 'malformed-envelope', response: () => json({ code: 0 }, 429, { 'Retry-After': 'invalid' }), code: 429, wait: 60 },
  ];
  for (const path of ['/redeem', '/cardkey/recycle', '/cardkey/cancel-queue']) for (const entry of cases) {
    await t.test(`${path} ${entry.name}`, async child => {
      let now = Date.now();
      child.mock.method(Date, 'now', () => now);
      let mutations = 0;
      const f = await fixture(child, async url => {
        if (String(url).endsWith('/verify-cardkey')) return json({ ...verified, data: { ...verified.data, status: path.endsWith('/cancel-queue') ? 3 : 0 } });
        mutations++;
        if (mutations === 1) return entry.response();
        return json({ code: 0, message: 'success', data: path === '/redeem' ? success.data : path.endsWith('/recycle') ? { newCardKey: 'replacement-card' } : { cancelled: true } });
      });
      const body = path === '/redeem' ? { cardKey, accountSession: accountId } : { cardKey, confirmed: true };
      const limited = await f.request(path, body);
      assert.equal(limited.status, 429);
      assert.equal(limited.body.code, entry.code);
      assert.equal(limited.body.uncertain, undefined);
      assert.equal(limited.headers.get('retry-after'), String(entry.wait));
      assert.equal(mutations, 1, 'rate limits never trigger automatic mutation retries');
      const state = await f.request('/operations/status', { cardKey });
      assert.equal(state.body.data.operation.phase, 'rejected');
      assert.equal(state.body.data.uncertain, false);
      const duringCooldown = await f.request(path, body);
      assert.equal(duringCooldown.status, 429);
      assert.equal(duringCooldown.body.code, 'RATE_LIMITED');
      assert.equal(duringCooldown.body.uncertain, undefined);
      assert.equal(mutations, 1);
      now += (entry.wait + 1) * 1000;
      const retry = await f.request(path, body);
      assert.equal(retry.status, 200);
      assert.equal(retry.body.code, 0);
      assert.equal(mutations, 2);
      assert.equal((await f.request('/operations/status', { cardKey })).body.data.operation.phase, 'succeeded');
    });
  }
});
