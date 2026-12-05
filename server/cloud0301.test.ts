import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Server } from 'node:http';
import test from 'node:test';
import express, { type ErrorRequestHandler } from 'express';
import { cloud0301BaseUrl, cloud0301Configured, cloud0301Request, detectCloud0301Card,
  registerCloud0301Callback, registerCloud0301Routes, type Cloud0301Options, Cloud0301Error } from './cloud0301.js';
import type { Cloud0301Order } from '../src/lib/cloud0301Types.js';

const prefix = '/api/providers/cloud0301';
const key = 'CDK-example';
const session = { accessToken: 'private-customer-access-token', user: { id: 'account-a', email: 'private@example.com' } };
const json = (value: unknown, status = 200, headers?: Record<string, string>) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const verification = (cdk = key, status = 'active') => ({ cdk_code: cdk, valid: status === 'active', plan: 'plus', status, reason_code: `cdk_${status}`, expires_at: '', message: '' });
const order = (client: string, patch: Partial<Cloud0301Order> = {}): Cloud0301Order => ({ order_id: `TASK-${client.replaceAll('-', '').slice(-16)}`, client_order_id: client,
  plan: 'plus', status: 'processing', reason_code: '', message: '正在处理', cdk_returned: false,
  created_at: '2026-10-05T08:00:00Z', updated_at: '2026-10-05T08:00:01Z', finished_at: null,
  progress: [{ step: 'submitted', status: 'done', at: '2026-10-05T08:00:00Z' }], ...patch });

async function start(upstreamFetch: typeof fetch, overrides: Partial<Cloud0301Options> = {}, storePath?: string) {
  const directory = await mkdtemp(join(tmpdir(), 'cloud0301-test-'));
  const options: Cloud0301Options = { baseUrl: 'https://supplier.example/api/open/v1', apiKey: 'ak-operator-private', apiSecret: 'sk-operator-private',
    storePath: storePath ?? join(directory, 'orders.json'), upstreamFetch, timeoutMs: 1000, mutationTimeoutMs: 1000, ...overrides };
  const app = express();
  registerCloud0301Callback(app, options);
  app.use(express.json({ limit: '1mb' }));
  registerCloud0301Routes(app, options);
  app.use(((error, _req, res, _next) => { res.status(error.status ?? 500).json({ code: 'invalid_request' }); }) as ErrorRequestHandler);
  const server: Server = await new Promise(resolve => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  return { options, url: `http://127.0.0.1:${address.port}${prefix}`, directory, close: async () => {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); await rm(directory, { recursive: true, force: true });
  } };
}
const post = (url: string, path: string, body: unknown) => fetch(`${url}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
function callbackHeaders(options: Cloud0301Options, path: string, raw: string, milliseconds = false, nonce = 'nonce-12345678') {
  const timestamp = String(milliseconds ? Date.now() : Math.floor(Date.now() / 1000));
  const canonical = ['POST', path, timestamp, nonce, createHash('sha256').update(raw).digest('hex')].join('\n');
  return { 'Content-Type': 'application/json', 'X-Api-Key': options.apiKey!, 'X-Timestamp': timestamp, 'X-Nonce': nonce,
    'X-Signature': createHmac('sha256', options.apiSecret!).update(canonical).digest('hex') };
}
async function callback(app: Awaited<ReturnType<typeof start>>, snapshot: Cloud0301Order, seq: number, suffix = '', nonce = `nonce-seq-${seq}`) {
  const raw = JSON.stringify({ event: 'order.finished', event_id: `${snapshot.order_id}-${seq}`, seq, sent_at: '2026-10-05T08:00:00Z', order: snapshot });
  return fetch(`${app.url}/callback${suffix}`, { method: 'POST', headers: callbackHeaders(app.options, `${prefix}/callback${suffix}`, raw, true, nonce), body: raw });
}

test('base URL/configuration reject credentials and paths, and all seven requests use correct raw-byte HMAC without exposing secrets', async () => {
  assert.equal(cloud0301BaseUrl('https://0301.cloud/'), 'https://0301.cloud/api/open/v1');
  assert.equal(cloud0301BaseUrl('https://0301.cloud/api/open/v1/'), 'https://0301.cloud/api/open/v1');
  for (const value of ['disabled', 'ftp://0301.cloud', 'https://user:pass@0301.cloud', 'https://0301.cloud?x=1', 'https://0301.cloud/other']) assert.equal(cloud0301BaseUrl(value), null);
  const nonces = new Set<string>();
  const options: Cloud0301Options = { baseUrl: cloud0301BaseUrl('https://0301.cloud'), apiKey: 'ak-operator-private', apiSecret: 'sk-operator-private', storePath: null, timeoutMs: 1000, mutationTimeoutMs: 1000,
    upstreamFetch: (async (input, init) => {
      const url = new URL(String(input)); const headers = init!.headers as Record<string, string>;
      assert.equal(headers['X-Api-Key'], options.apiKey); assert.equal(init!.redirect, 'error');
      assert.match(headers['X-Nonce'], /^[A-Za-z0-9_-]{8,64}$/); assert.equal(nonces.has(headers['X-Nonce']), false); nonces.add(headers['X-Nonce']);
      const raw = typeof init!.body === 'string' ? init!.body : '';
      const canonical = [init!.method, url.pathname, headers['X-Timestamp'], headers['X-Nonce'], createHash('sha256').update(raw).digest('hex')].join('\n');
      assert.equal(headers['X-Signature'], createHmac('sha256', options.apiSecret!).update(canonical).digest('hex'));
      if (url.pathname.endsWith('/ping')) return json({ ok: true, key_name: 'merchant-private', server_time: '2026-10-05T08:00:00Z', api_secret: options.apiSecret });
      if (url.pathname.endsWith('/capacity')) return json({ available: true, paused: false, plans: { plus: 'ok', future: 'low' } });
      if (url.pathname.endsWith('/cdk/verify')) return json({ ...verification(), session, secret: 'private' });
      if (url.pathname.endsWith('/orders/query')) return json({ orders: [order('test-client')], not_found: [] });
      return json({ order: { ...order('test-client'), accessToken: session.accessToken }, ...(url.pathname.endsWith('/orders') ? { duplicate: false } : {}) });
    }) as typeof fetch };
  assert.equal(cloud0301Configured(options), true);
  const requests = [['/ping', 'GET'], ['/capacity', 'GET'], ['/cdk/verify', 'POST'], ['/orders', 'POST'], ['/orders/TASK-test', 'GET'], ['/client-orders/test-client', 'GET'], ['/orders/query', 'POST']] as const;
  for (const [path, method] of requests) {
    const result = await cloud0301Request(options, path, method, method === 'POST' ? { cdk_code: key, session } : undefined);
    assert.equal(result.status, 200); assert.equal(JSON.stringify(result.payload).includes('private'), false);
  }
  assert.equal(nonces.size, 7);
});

test('creation persists reservation before sending, lookup paths require CDK ownership, and restart reuses the same order', async t => {
  let current: Cloud0301Order | undefined; let mutations = 0; let options: Cloud0301Options;
  const fake = (async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/cdk/verify')) return json(verification(JSON.parse(String(init!.body)).cdk_code));
    if (path.endsWith('/orders') && init!.method === 'POST') {
      mutations++; const body = JSON.parse(String(init!.body));
      const disk = await readFile(options.storePath!, 'utf8');
      assert.ok(disk.includes(body.client_order_id));
      for (const secret of [key, session.accessToken, session.user.email, options.apiKey!, options.apiSecret!]) assert.equal(disk.includes(secret), false);
      current = order(body.client_order_id); return json({ order: current, duplicate: false });
    }
    return current ? json({ order: current }) : json({ code: 'order_not_found', message: 'missing' }, 404);
  }) as typeof fetch;
  const app = await start(fake); options = app.options; t.after(app.close);
  const created = await (await post(app.url, '/orders', { cdk_code: key, session })).json();
  assert.equal(created.duplicate, false); assert.match(created.order.client_order_id, /^site-/);
  assert.equal((await post(app.url, '/orders/lookup', { cdk_code: 'someone-else', order_id: current!.order_id })).status, 404);
  assert.equal((await post(app.url, '/client-orders/lookup', { cdk_code: key, client_order_id: current!.client_order_id })).status, 200);
  assert.equal((await fetch(`${app.url}/orders/${current!.order_id}`, { headers: { 'X-Activation-Key': key } })).status, 200);
  assert.equal((await fetch(`${app.url}/orders/${current!.order_id}`)).status, 400);
  const duplicate = await (await post(app.url, '/orders', { cdk_code: key, session })).json(); assert.equal(duplicate.duplicate, true);
  const restarted = await start(fake, {}, options.storePath!); t.after(restarted.close);
  const replay = await (await post(restarted.url, '/orders', { cdk_code: key, session })).json();
  assert.equal(replay.duplicate, true); assert.equal(replay.order.client_order_id, created.order.client_order_id); assert.equal(mutations, 1);
});

test('polling verification reconciles progress without callbacks and resolver identifies used/disabled/expired cards', async t => {
  let current: Cloud0301Order | undefined; let cdkStatus = 'active'; let reads = 0;
  const app = await start((async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/cdk/verify')) return json(verification(key, cdkStatus));
    if (path.endsWith('/orders') && init!.method === 'POST') { current = order(JSON.parse(String(init!.body)).client_order_id); return json({ order: current, duplicate: false }); }
    reads++; return json({ order: current });
  }) as typeof fetch); t.after(app.close);
  await post(app.url, '/orders', { cdk_code: key, session });
  current = { ...current!, status: 'completed', reason_code: 'recharge_succeeded', updated_at: '2026-10-05T08:02:00Z', finished_at: '2026-10-05T08:02:00Z' };
  cdkStatus = 'used';
  const verified = await (await post(app.url, '/cdk/verify', { cdk_code: key })).json(); assert.equal(verified.order.status, 'completed'); assert.equal(reads, 1);
  for (const state of ['used', 'disabled', 'expired']) { cdkStatus = state; const result = await detectCloud0301Card(app.options, key); assert.equal(result.recognized, true); assert.equal(result.missing, false); }
  cdkStatus = 'not_found'; const missing = await detectCloud0301Card(app.options, key); assert.equal(missing.recognized, false); assert.equal(missing.missing, true);
});

test('uncertain creation survives restart and retries proven absence with the same ID even after session refresh', async t => {
  let client = ''; let accepted = false; let mutations = 0;
  const app = await start((async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/cdk/verify')) return json(verification());
    if (path.endsWith('/orders') && init!.method === 'POST') { mutations++; const body = JSON.parse(String(init!.body)); assert.equal(client === '' || client === body.client_order_id, true); client = body.client_order_id;
      if (!accepted) throw new Error('network lost after send'); return json({ order: order(client), duplicate: false }); }
    return json({ code: 'order_not_found', message: 'missing' }, 404);
  }) as typeof fetch); t.after(app.close);
  const first = await post(app.url, '/orders', { cdk_code: key, session }); const uncertain = await first.json();
  assert.equal(first.status, 502); assert.equal(uncertain.uncertain, true); assert.equal(uncertain.client_order_id, client); assert.equal(mutations, 1);
  const newAttempt = await post(app.url, '/orders', { cdk_code: key, session, new_attempt: true }); assert.equal(newAttempt.status, 409); assert.equal(mutations, 1);
  accepted = true;
  const restarted = await start(app.options.upstreamFetch, {}, app.options.storePath!); t.after(restarted.close);
  const replay = await (await post(restarted.url, '/orders', { cdk_code: key, session: { ...session, accessToken: 'new-token' } })).json(); assert.equal(replay.order.client_order_id, client); assert.equal(mutations, 2);
});

test('concurrent sends and another CDK for the same account are blocked while processing, including after restart', async t => {
  let release: (() => void) | undefined; let current: Cloud0301Order | undefined; let mutations = 0;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const app = await start((async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/cdk/verify')) return json(verification(JSON.parse(String(init!.body)).cdk_code));
    if (path.endsWith('/orders') && init!.method === 'POST') { mutations++; current = order(JSON.parse(String(init!.body)).client_order_id); await pending; return json({ order: current, duplicate: false }); }
    return json({ order: current });
  }) as typeof fetch); t.after(app.close);
  const first = post(app.url, '/orders', { cdk_code: key, session });
  while (mutations === 0) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal((await post(app.url, '/orders', { cdk_code: key, session })).status, 409);
  assert.equal((await post(app.url, '/orders', { cdk_code: 'different-card', session })).status, 409);
  release!(); assert.equal((await first).status, 200);
  const restarted = await start(app.options.upstreamFetch, {}, app.options.storePath!); t.after(restarted.close);
  const other = await post(restarted.url, '/orders', { cdk_code: 'different-card', session }); assert.equal(other.status, 409); assert.equal((await other.json()).code, 'ACCOUNT_ORDER_IN_PROGRESS'); assert.equal(mutations, 1);
});

test('returned retry requires fresh order and key checks, generates a new ID, and completed/processing results forbid it', async t => {
  let current: Cloud0301Order | undefined; const ids: string[] = []; let cdkStatus = 'active';
  const app = await start((async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/cdk/verify')) return json(verification(key, cdkStatus));
    if (path.endsWith('/orders') && init!.method === 'POST') { const client = JSON.parse(String(init!.body)).client_order_id; ids.push(client); current = order(client); return json({ order: current, duplicate: false }); }
    return json({ order: current });
  }) as typeof fetch); t.after(app.close);
  await post(app.url, '/orders', { cdk_code: key, session });
  assert.equal((await post(app.url, '/orders', { cdk_code: key, session, new_attempt: true })).status, 409);
  current = { ...current!, status: 'returned', cdk_returned: true, updated_at: '2026-10-05T08:01:00Z' };
  cdkStatus = 'disabled'; assert.equal((await post(app.url, '/orders', { cdk_code: key, session, new_attempt: true })).status, 409);
  cdkStatus = 'active'; assert.equal((await post(app.url, '/orders', { cdk_code: key, session, new_attempt: true })).status, 200);
  assert.equal(ids.length, 2); assert.notEqual(ids[0], ids[1]);
});

test('callbacks verify raw bytes/query/millisecond timestamps and persist maximum seq across restart, corrections, and reopen', async t => {
  let current: Cloud0301Order | undefined;
  const app = await start((async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/cdk/verify')) return json(verification());
    if (path.endsWith('/orders') && init!.method === 'POST') { current = order(JSON.parse(String(init!.body)).client_order_id); return json({ order: current, duplicate: false }); }
    return json({ order: current }); // Stale polling response must not erase a newer callback.
  }) as typeof fetch); t.after(app.close);
  await post(app.url, '/orders', { cdk_code: key, session });
  const completed = { ...current!, status: 'completed' as const, updated_at: '2026-10-05T08:02:00Z' };
  assert.equal((await callback(app, completed, 3, '?shop=1', 'nonce-retry-3')).status, 200);
  assert.equal((await callback(app, completed, 3, '?shop=1')).status, 200);
  assert.equal((await callback(app, current!, 2)).status, 200);
  let recovery = await (await post(app.url, '/cdk/verify', { cdk_code: key })).json(); assert.equal(recovery.order.status, 'completed');
  const restarted = await start(app.options.upstreamFetch, {}, app.options.storePath!); t.after(restarted.close);
  assert.equal((await callback(restarted, current!, 1)).status, 200);
  recovery = await (await post(restarted.url, '/cdk/verify', { cdk_code: key })).json(); assert.equal(recovery.order.status, 'completed');
  assert.equal((await callback(restarted, { ...current!, updated_at: '2026-10-05T08:03:00Z' }, 4)).status, 200);
  recovery = await (await post(restarted.url, '/cdk/verify', { cdk_code: key })).json(); assert.equal(recovery.order.status, 'processing');
  assert.equal((await post(restarted.url, '/orders', { cdk_code: key, session, new_attempt: true })).status, 409);
  const raw = ' { "event": "ping" } ';
  const path = `${prefix}/callback?hello=world`;
  const headers = callbackHeaders(app.options, path, raw);
  assert.equal((await fetch(`${app.url}/callback?hello=world`, { method: 'POST', headers, body: raw })).status, 200);
  assert.equal((await fetch(`${app.url}/callback?hello=world`, { method: 'POST', headers, body: raw })).status, 200);
  assert.equal((await fetch(`${app.url}/callback?hello=other`, { method: 'POST', headers, body: raw })).status, 401);
  assert.equal((await fetch(`${app.url}/callback?hello=world`, { method: 'POST', headers, body: raw.trim() })).status, 401);
  const staleHeaders = { ...headers, 'X-Timestamp': '100' };
  assert.equal((await fetch(`${app.url}/callback?hello=world`, { method: 'POST', headers: staleHeaders, body: raw })).status, 401);
});

test('fresh equal-second reads apply corrections after callbacks while an overlapping newer callback wins', async t => {
  let current: Cloud0301Order | undefined; let hold = false; let readStarted = false; let release: (() => void) | undefined;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const app = await start((async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/cdk/verify')) return json(verification());
    if (path.endsWith('/orders') && init!.method === 'POST') { current = order(JSON.parse(String(init!.body)).client_order_id); return json({ order: current, duplicate: false }); }
    const snapshot = current;
    if (hold) { readStarted = true; await pending; }
    return json({ order: snapshot });
  }) as typeof fetch); t.after(app.close);
  await post(app.url, '/orders', { cdk_code: key, session });
  assert.equal((await callback(app, current!, 1)).status, 200);
  current = { ...current!, status: 'completed' };
  const corrected = await (await post(app.url, '/cdk/verify', { cdk_code: key })).json(); assert.equal(corrected.order.status, 'completed');
  hold = true; const inFlight = post(app.url, '/cdk/verify', { cdk_code: key });
  while (!readStarted) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal((await callback(app, { ...current!, status: 'processing' }, 2)).status, 200);
  release!(); const updated = await (await inFlight).json(); assert.equal(updated.order.status, 'processing');
});

test('the same token cannot bypass the account guard by editing metadata and stale account snapshots reconcile before another CDK', async t => {
  let current: Cloud0301Order | undefined; let mutations = 0;
  const app = await start((async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/cdk/verify')) return json(verification(JSON.parse(String(init!.body)).cdk_code));
    if (path.endsWith('/orders') && init!.method === 'POST') { mutations++; current = order(JSON.parse(String(init!.body)).client_order_id); return json({ order: current, duplicate: false }); }
    return json({ order: current });
  }) as typeof fetch); t.after(app.close);
  await post(app.url, '/orders', { cdk_code: key, session });
  const edited = { ...session, user: { id: 'forged-different-account', email: 'different@example.com' } };
  const blocked = await post(app.url, '/orders', { cdk_code: 'second-card', session: edited }); assert.equal(blocked.status, 409); assert.equal(mutations, 1);
  const refusal = await blocked.json(); assert.equal(refusal.uncertain, undefined); assert.equal(refusal.client_order_id, undefined);
  current = { ...current!, status: 'completed' }; // Equal updated_at is valid: the provider's dates have seconds precision.
  assert.equal((await post(app.url, '/orders', { cdk_code: 'second-card', session: edited })).status, 200); assert.equal(mutations, 2);
});

test('a reopened historical attempt blocks a new attempt on the same CDK even when the latest attempt returned to a different account', async t => {
  const orders = new Map<string, Cloud0301Order>(); let mutations = 0;
  const app = await start((async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/cdk/verify')) return json(verification());
    if (path.endsWith('/orders') && init!.method === 'POST') { mutations++; const client = JSON.parse(String(init!.body)).client_order_id; const snapshot = order(client); orders.set(client, snapshot); return json({ order: snapshot, duplicate: false }); }
    return json({ order: orders.get(decodeURIComponent(path.split('/').at(-1)!)) });
  }) as typeof fetch); t.after(app.close);
  const first = (await (await post(app.url, '/orders', { cdk_code: key, session })).json()).order as Cloud0301Order;
  orders.set(first.client_order_id, { ...first, status: 'returned', cdk_returned: true, updated_at: '2026-10-05T08:01:00Z' });
  const second = (await (await post(app.url, '/orders', { cdk_code: key, session, new_attempt: true })).json()).order as Cloud0301Order;
  const reopened = { ...first, status: 'processing' as const, updated_at: '2026-10-05T08:03:00Z' }; orders.set(first.client_order_id, reopened);
  assert.equal((await callback(app, reopened, 3)).status, 200);
  orders.set(second.client_order_id, { ...second, status: 'returned', cdk_returned: true, updated_at: '2026-10-05T08:04:00Z' });
  const next = await post(app.url, '/orders', { cdk_code: key, session: { accessToken: 'different-token', user: { id: 'different-account' } }, new_attempt: true });
  assert.equal(next.status, 409); assert.equal((await next.json()).code, 'PREVIOUS_ORDER_IN_PROGRESS'); assert.equal(mutations, 2);
});

test('a documented plan_unavailable refusal is certain and permits a corrected same-ID submission', async t => {
  let refused = true; let client = ''; let mutations = 0;
  const app = await start((async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/cdk/verify')) return json(verification());
    if (path.endsWith('/orders') && init!.method === 'POST') {
      mutations++; const id = JSON.parse(String(init!.body)).client_order_id; if (client) assert.equal(id, client); client = id;
      return refused ? json({ code: 'plan_unavailable', message: 'upstream refused' }, 503) : json({ order: order(client), duplicate: false });
    }
    assert.fail('A proven rejection has no order to reconcile');
  }) as typeof fetch); t.after(app.close);
  const first = await post(app.url, '/orders', { cdk_code: key, session }); assert.equal(first.status, 503); assert.equal((await first.json()).uncertain, undefined);
  refused = false; assert.equal((await post(app.url, '/orders', { cdk_code: key, session })).status, 200); assert.equal(mutations, 2);
});

test('explicitly refused sessions can be replaced without changing their persisted order ID or retrying automatically', async t => {
  for (const code of ['session_invalid', 'session_expired']) {
    for (const encoding of ['object', 'JSON-string']) {
      await t.test(`${code}: ${encoding} replacement`, async t => {
        const originalSession = '{  "accessToken" : "original-session-token", "user":{"id":"account-a"}, "expires":"2000-01-01T00:00:00Z" }\n';
        const replacementObject = { accessToken: 'replacement-session-token', user: { id: 'account-a' }, expires: '2000-01-01T00:00:00Z' };
        const replacementSession = encoding === 'object' ? replacementObject : ' \n' + JSON.stringify(replacementObject, null, 2) + '\n ';
        let refused = true;
        const sent: { client_order_id: string; cdk_code: string; session: unknown }[] = [];
        const app = await start(async (input, init) => {
          const path = new URL(String(input)).pathname;
          if (path.endsWith('/cdk/verify')) return json(verification());
          assert.equal(path, '/api/open/v1/orders'); assert.equal(init?.method, 'POST');
          const body = JSON.parse(String(init?.body)); sent.push(body);
          assert.deepEqual(Object.keys(body).sort(), ['cdk_code', 'client_order_id', 'session']);
          return refused ? json({ code, message: 'Supplier refused this session' }, 400)
            : json({ order: order(body.client_order_id), duplicate: false });
        });
        t.after(app.close);
        const first = await post(app.url, '/orders', { cdk_code: key, session: originalSession });
        assert.equal(first.status, 400);
        const failure = await first.json();
        assert.equal(failure.code, code); assert.equal(failure.uncertain, undefined);
        assert.equal(failure.client_order_id, sent[0].client_order_id);
        assert.equal(sent.length, 1); assert.equal(sent[0].session, originalSession);
        assert.equal(JSON.parse(sent[0].session as string).accessToken, 'original-session-token');
        const disk = await readFile(app.options.storePath!, 'utf8');
        assert.ok(disk.includes(failure.client_order_id)); assert.ok(disk.includes('"phase":"rejected"'));
        assert.equal(disk.includes('original-session-token'), false);
        const restarted = await start(app.options.upstreamFetch, {}, app.options.storePath!);
        t.after(restarted.close);
        const verificationResponse = await post(restarted.url, '/cdk/verify', { cdk_code: key });
        assert.equal(verificationResponse.status, 200);
        const checked = await verificationResponse.json();
        assert.equal(checked.valid, true); assert.equal(checked.client_order_id, failure.client_order_id);
        assert.equal(checked.uncertain, undefined); assert.equal(sent.length, 1);
        refused = false;
        const retry = await post(restarted.url, '/orders', { cdk_code: key, client_order_id: checked.client_order_id, session: replacementSession });
        assert.equal(retry.status, 200);
        const accepted = await retry.json();
        assert.equal(accepted.order.status, 'processing'); assert.equal(accepted.order.client_order_id, failure.client_order_id);
        assert.equal(accepted.duplicate, false); assert.equal(sent.length, 2);
        assert.equal(sent[1].client_order_id, sent[0].client_order_id); assert.equal(sent[1].cdk_code, key);
        assert.deepEqual(sent[1].session, replacementSession);
        const replacement = typeof sent[1].session === 'string' ? JSON.parse(sent[1].session) : sent[1].session as typeof replacementObject;
        assert.equal(replacement.accessToken, replacementObject.accessToken);
        assert.equal(JSON.stringify(accepted).includes(replacementObject.accessToken), false);
      });
    }
  }
});

test('a 502 session refusal remains uncertain and recovers its original ID without automatic resubmission', async t => {
  let accepted: Cloud0301Order | undefined;
  let visible = false;
  let mutations = 0;
  let lookups = 0;
  const app = await start(async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/cdk/verify')) return json(verification());
    if (path.endsWith('/orders') && init?.method === 'POST') {
      mutations++;
      const body = JSON.parse(String(init.body));
      assert.deepEqual(body.session, session);
      accepted = order(body.client_order_id);
      return json({ code: 'session_invalid', message: 'Result is not confirmed' }, 502);
    }
    assert.ok(accepted); assert.equal(init?.method, 'GET');
    assert.equal(path, `/api/open/v1/client-orders/${accepted.client_order_id}`);
    lookups++;
    return visible ? json({ order: accepted }) : json({ code: 'order_not_found', message: 'Not yet visible' }, 404);
  });
  t.after(app.close);
  const first = await post(app.url, '/orders', { cdk_code: key, session });
  assert.equal(first.status, 502);
  const failure = await first.json();
  assert.equal(failure.code, 'session_invalid'); assert.equal(failure.uncertain, true);
  assert.equal(failure.client_order_id, accepted!.client_order_id); assert.equal(mutations, 1);
  const restarted = await start(app.options.upstreamFetch, {}, app.options.storePath!);
  t.after(restarted.close);
  const checking = await post(restarted.url, '/cdk/verify', { cdk_code: key });
  assert.equal(checking.status, 200);
  const pending = await checking.json();
  assert.equal(pending.uncertain, true); assert.equal(pending.client_order_id, failure.client_order_id);
  assert.equal(pending.order, undefined); assert.equal(mutations, 1);
  const newAttempt = await post(restarted.url, '/orders', { cdk_code: key, session, new_attempt: true });
  assert.equal(newAttempt.status, 409); assert.equal((await newAttempt.json()).uncertain, true); assert.equal(mutations, 1);
  visible = true;
  const recovered = await post(restarted.url, '/client-orders/lookup', { cdk_code: key, client_order_id: failure.client_order_id });
  assert.equal(recovered.status, 200);
  assert.equal((await recovered.json()).order.client_order_id, failure.client_order_id); assert.equal(mutations, 1);
  const replay = await post(restarted.url, '/orders', { cdk_code: key, session: { ...session, accessToken: 'replacement-after-uncertain' }, client_order_id: failure.client_order_id });
  assert.equal(replay.status, 200);
  const duplicate = await replay.json();
  assert.equal(duplicate.duplicate, true); assert.equal(duplicate.order.order_id, accepted!.order_id);
  assert.equal(duplicate.order.client_order_id, failure.client_order_id); assert.equal(mutations, 1); assert.equal(lookups, 4);
});

test('a bound signed callback wins over a contradictory creation refusal or transport failure', async t => {
  for (const scenario of [
    { status: 'processing', failure: 'refusal' }, { status: 'completed', failure: 'refusal' },
    { status: 'returned', failure: 'refusal' }, { status: 'failed', failure: 'refusal' },
    { status: 'completed', failure: 'network' }, { status: 'processing', failure: 'timeout' },
  ] as const) {
    await t.test(`${scenario.status} callback before ${scenario.failure}`, async t => {
      let snapshot: Cloud0301Order | undefined;
      let mutations = 0;
      const app = await start(async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith('/cdk/verify')) return json(verification());
        if (init?.method === 'GET') {
          assert.ok(snapshot); assert.equal(path, `/api/open/v1/client-orders/${snapshot.client_order_id}`);
          return json({ order: snapshot });
        }
        assert.equal(path, '/api/open/v1/orders'); mutations++;
        const client = JSON.parse(String(init?.body)).client_order_id;
        snapshot = order(client, { status: scenario.status, cdk_returned: scenario.status === 'returned',
          reason_code: scenario.status === 'completed' ? 'recharge_succeeded' : scenario.status === 'returned' ? 'no_charge_cdk_returned' : scenario.status === 'failed' ? 'task_closed' : '',
          updated_at: '2026-10-05T08:01:00Z', finished_at: scenario.status === 'processing' ? null : '2026-10-05T08:01:00Z' });
        assert.equal((await callback(app, snapshot, 1, '?before=creation-result')).status, 200);
        if (scenario.failure === 'network') throw new Error('Connection lost after callback');
        if (scenario.failure === 'timeout') {
          return new Promise<Response>((_resolve, reject) => {
            const abort = () => reject(new Error('Creation response timed out after callback'));
            init?.signal?.addEventListener('abort', abort, { once: true });
            if (init?.signal?.aborted) abort();
          });
        }
        return json({ code: 'session_invalid', message: 'Contradictory refusal after accepted callback' }, 400);
      }, { mutationTimeoutMs: 250 });
      t.after(app.close);
      const response = await post(app.url, '/orders', { cdk_code: key, session });
      assert.equal(response.status, 200);
      const restored = await response.json();
      assert.equal(restored.duplicate, true); assert.equal(restored.order.status, scenario.status);
      assert.equal(restored.order.client_order_id, snapshot!.client_order_id); assert.equal(restored.order.order_id, snapshot!.order_id);
      assert.equal(restored.code, undefined); assert.equal(restored.uncertain, undefined); assert.equal(mutations, 1);
      const attempts = Object.values(JSON.parse(await readFile(app.options.storePath!, 'utf8')).entries).flat() as Array<{ phase: string; order: Cloud0301Order }>;
      assert.equal(attempts.length, 1); assert.equal(attempts[0].phase, 'accepted'); assert.equal(attempts[0].order.status, scenario.status);
      const replay = await post(app.url, '/orders', { cdk_code: key, session });
      assert.equal(replay.status, 200);
      const duplicate = await replay.json();
      assert.equal(duplicate.duplicate, true); assert.equal(duplicate.order.client_order_id, snapshot!.client_order_id);
      assert.equal(duplicate.order.status, scenario.status); assert.equal(mutations, 1);
    });
  }
});

test('foreign, unbound and unsigned callbacks cannot turn a refused creation into a confirmed order', async t => {
  for (const scenario of ['foreign', 'unbound', 'invalid-signature'] as const) {
    await t.test(scenario, async t => {
      let foreign: Cloud0301Order | undefined;
      let targetMutations = 0;
      const app = await start(async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith('/cdk/verify')) return json(verification(JSON.parse(String(init?.body)).cdk_code));
        assert.equal(path, '/api/open/v1/orders'); assert.equal(init?.method, 'POST');
        const body = JSON.parse(String(init?.body));
        if (body.cdk_code === 'another-key') {
          foreign = order(body.client_order_id, { status: 'completed', reason_code: 'recharge_succeeded', finished_at: '2026-10-05T08:00:01Z' });
          return json({ order: foreign, duplicate: false });
        }
        targetMutations++;
        const snapshot = scenario === 'foreign' ? foreign! : order(scenario === 'unbound' ? 'unknown-client' : body.client_order_id,
          { status: 'completed', reason_code: 'recharge_succeeded', finished_at: '2026-10-05T08:00:01Z' });
        if (scenario === 'invalid-signature') {
          const raw = JSON.stringify({ event: 'order.finished', event_id: `${snapshot.order_id}-1`, seq: 1, sent_at: '2026-10-05T08:00:01Z', order: snapshot });
          const path = `${prefix}/callback`;
          const result = await fetch(`${app.url}/callback`, { method: 'POST', body: raw,
            headers: { ...callbackHeaders(app.options, path, raw), 'X-Signature': '0'.repeat(64) } });
          assert.equal(result.status, 401);
        } else assert.equal((await callback(app, snapshot, 1)).status, 200);
        return json({ code: 'session_invalid', message: 'Session refused' }, 400);
      });
      t.after(app.close);
      if (scenario === 'foreign') assert.equal((await post(app.url, '/orders', { cdk_code: 'another-key', session })).status, 200);
      const response = await post(app.url, '/orders', { cdk_code: key, session });
      assert.equal(response.status, 400);
      const refused = await response.json();
      assert.equal(refused.code, 'session_invalid'); assert.equal(refused.uncertain, undefined); assert.equal(refused.order, undefined);
      assert.equal(targetMutations, 1);
      const attempts = Object.values(JSON.parse(await readFile(app.options.storePath!, 'utf8')).entries).flat() as Array<{ client_order_id: string; phase: string; order?: Cloud0301Order }>;
      const target = attempts.find(attempt => attempt.client_order_id === refused.client_order_id);
      assert.ok(target); assert.equal(target.phase, 'rejected'); assert.equal(target.order, undefined);
    });
  }
});

test('a previously rejected request can recover its original order when a fresh CDK check reports used', async t => {
  for (const scenario of ['processing', 'completed', 'not-found', 'foreign-client'] as const) {
    await t.test(scenario, async t => {
      let used = false;
      let client = '';
      let mutations = 0;
      let lookups = 0;
      const app = await start(async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith('/cdk/verify')) return json(verification(key, used ? 'used' : 'active'));
        if (path.endsWith('/orders') && init?.method === 'POST') {
          mutations++;
          client = JSON.parse(String(init.body)).client_order_id;
          return json({ code: 'session_invalid', message: 'Refused before order became visible' }, 400);
        }
        assert.equal(init?.method, 'GET'); assert.equal(path, `/api/open/v1/client-orders/${client}`); lookups++;
        if (scenario === 'not-found') return json({ code: 'order_not_found', message: 'Missing' }, 404);
        return json({ order: order(scenario === 'foreign-client' ? 'other-merchant-client' : client, {
          status: scenario === 'completed' ? 'completed' : 'processing', reason_code: scenario === 'completed' ? 'recharge_succeeded' : '',
          finished_at: scenario === 'completed' ? '2026-10-05T08:00:01Z' : null,
        }) });
      });
      t.after(app.close);
      const first = await post(app.url, '/orders', { cdk_code: key, session });
      assert.equal(first.status, 400);
      const rejected = await first.json();
      assert.equal(rejected.code, 'session_invalid'); assert.equal(rejected.client_order_id, client);
      assert.equal(rejected.uncertain, undefined); assert.equal(mutations, 1); assert.equal(lookups, 0);
      const active = await post(app.url, '/cdk/verify', { cdk_code: key });
      assert.equal(active.status, 200); assert.equal((await active.json()).order, undefined); assert.equal(lookups, 0);
      used = true;
      const verified = await post(app.url, '/cdk/verify', { cdk_code: key });
      const recovered = await verified.json();
      assert.equal(lookups, 1); assert.equal(mutations, 1);
      if (scenario === 'foreign-client') {
        assert.equal(verified.status, 502); assert.equal(recovered.code, 'UPSTREAM_IDENTITY_MISMATCH'); assert.equal(recovered.order, undefined);
      } else {
        assert.equal(verified.status, 200); assert.equal(recovered.status, 'used'); assert.equal(recovered.valid, false);
        assert.equal(recovered.client_order_id, client); assert.equal(recovered.uncertain, undefined);
        if (scenario === 'not-found') assert.equal(recovered.order, undefined);
        else {
          assert.equal(recovered.order.status, scenario); assert.equal(recovered.order.client_order_id, client);
        }
      }
      const attempts = Object.values(JSON.parse(await readFile(app.options.storePath!, 'utf8')).entries).flat() as Array<{ client_order_id: string; phase: string; order?: Cloud0301Order }>;
      assert.equal(attempts.length, 1); assert.equal(attempts[0].client_order_id, client);
      if (scenario === 'not-found' || scenario === 'foreign-client') {
        assert.equal(attempts[0].phase, 'rejected'); assert.equal(attempts[0].order, undefined);
      } else {
        assert.equal(attempts[0].phase, 'accepted'); assert.equal(attempts[0].order?.status, scenario);
      }
    });
  }
});

test('batch authorizes every ID, rejects foreign/incomplete snapshots, and covers both ID lists', async t => {
  let current: Cloud0301Order | undefined; let scenario = 'valid'; let queryCalls = 0;
  const app = await start((async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/cdk/verify')) return json(verification());
    if (path.endsWith('/orders') && init!.method === 'POST') { current = order(JSON.parse(String(init!.body)).client_order_id); return json({ order: current, duplicate: false }); }
    if (path.endsWith('/orders/query')) { queryCalls++; const body = JSON.parse(String(init!.body)); assert.equal(body.cdk_codes, undefined);
      return json({ orders: scenario === 'missing' ? [] : [scenario === 'foreign' ? { ...current!, client_order_id: 'foreign-merchant-order' } : current], not_found: [] }); }
    return json({ order: current });
  }) as typeof fetch); t.after(app.close);
  await post(app.url, '/orders', { cdk_code: key, session });
  const body = { order_ids: [current!.order_id], client_order_ids: [current!.client_order_id], cdk_codes: [key] };
  assert.equal((await post(app.url, '/orders/query', body)).status, 200);
  const unbound = await post(app.url, '/orders/query', { ...body, cdk_codes: ['other-key'] }); assert.equal(unbound.status, 200);
  assert.deepEqual(await unbound.json(), { orders: [], not_found: [current!.order_id, current!.client_order_id] }); assert.equal(queryCalls, 1);
  const partial = await (await post(app.url, '/orders/query', { ...body, order_ids: [current!.order_id, 'TASK-not-owned'] })).json();
  assert.equal(partial.orders.length, 1); assert.deepEqual(partial.not_found, ['TASK-not-owned']);
  scenario = 'foreign'; assert.equal((await post(app.url, '/orders/query', body)).status, 502);
  scenario = 'missing'; assert.equal((await post(app.url, '/orders/query', body)).status, 502);
  assert.equal((await post(app.url, '/orders/query', { order_ids: Array(101).fill(current!.order_id), cdk_codes: [key] })).status, 400);
});

test('unbound client IDs, invalid CDKs, bad sessions, corrupt/unwritable ledgers, and unexpected fields fail before mutation', async t => {
  let calls = 0;
  const app = await start((async (input) => { calls++; assert.ok(String(input).endsWith('/cdk/verify')); return json(verification(key, 'not_found')); }) as typeof fetch); t.after(app.close);
  assert.equal((await post(app.url, '/orders', { cdk_code: key, session, client_order_id: 'merchant-existing' })).status, 409); assert.equal(calls, 0);
  assert.equal((await post(app.url, '/orders', { cdk_code: key, session: { sessionToken: 'only' } })).status, 400); assert.equal(calls, 0);
  assert.equal((await post(app.url, '/orders', { cdk_code: key, session })).status, 404); assert.equal(calls, 1);
  await assert.rejects(readFile(app.options.storePath!, 'utf8'), { code: 'ENOENT' });
  const corrupt = join(app.directory, 'bad.json'); await writeFile(corrupt, '{bad-json');
  const broken = await start(app.options.upstreamFetch, {}, corrupt); t.after(broken.close);
  assert.equal((await post(broken.url, '/orders', { cdk_code: key, session })).status, 503); assert.equal(calls, 1);
  const unwritable = await start((async () => json(verification())) as typeof fetch, { storePath: '/proc/cloud0301-orders.json' }); t.after(unwritable.close);
  assert.equal((await post(unwritable.url, '/orders', { cdk_code: key, session })).status, 503);
  assert.equal((await post(app.url, '/cdk/verify', { cdk_code: key, secret: 'x' })).status, 400);
});

test('new-attempt preflight shares one timeout and cannot dispatch after its read budget expires', async t => {
  let slowPreflight = false;
  let current: Cloud0301Order | undefined;
  let writes = 0;
  let completedVerifications = 0;
  const app = await start(async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/cdk/verify')) {
      if (slowPreflight) await delay(120, undefined, { signal: init?.signal ?? undefined });
      completedVerifications++;
      return json(verification());
    }
    if (path.includes('/client-orders/')) {
      if (slowPreflight) await delay(120, undefined, { signal: init?.signal ?? undefined });
      return json({ order: current });
    }
    assert.ok(path.endsWith('/orders'));
    writes++;
    current = order(JSON.parse(String(init?.body)).client_order_id, {
      status: 'returned', cdk_returned: true, reason_code: 'no_charge_cdk_returned', finished_at: '2026-10-05T08:00:01Z',
    });
    return json({ order: current, duplicate: false });
  }, { timeoutMs: 200, mutationTimeoutMs: 500 });
  t.after(app.close);
  assert.equal((await post(app.url, '/orders', { cdk_code: key, session })).status, 200);
  slowPreflight = true;
  const expired = await post(app.url, '/orders', { cdk_code: key, session, new_attempt: true });
  assert.equal(expired.status, 504);
  assert.equal((await expired.json()).code, 'UPSTREAM_TIMEOUT');
  assert.equal(completedVerifications, 1);
  assert.equal(writes, 1);
  slowPreflight = false;
  assert.equal((await post(app.url, '/orders', { cdk_code: key, session, new_attempt: true })).status, 200);
  assert.equal(writes, 2);
});

test('creation retains its full POST timeout after successful preliminary checks', async t => {
  let writes = 0;
  const app = await start(async (input, init) => {
    if (String(input).endsWith('/cdk/verify')) {
      await delay(80, undefined, { signal: init?.signal ?? undefined });
      return json(verification());
    }
    assert.ok(String(input).endsWith('/orders'));
    writes++;
    await delay(260, undefined, { signal: init?.signal ?? undefined });
    return json({ order: order(JSON.parse(String(init?.body)).client_order_id), duplicate: false });
  }, { timeoutMs: 200, mutationTimeoutMs: 300 });
  t.after(app.close);
  const response = await post(app.url, '/orders', { cdk_code: key, session });
  assert.equal(response.status, 200);
  const created = await response.json();
  assert.equal(created.order.status, 'processing');
  assert.equal(created.duplicate, false);
  assert.equal(writes, 1);
});

test('timeouts and malformed/secret responses remain uncertain for creation, and unknown prototype codes are safe strings', async () => {
  const options: Cloud0301Options = { baseUrl: 'https://supplier.example/api/open/v1', apiKey: 'operator-private-key', apiSecret: 'operator-private-secret', storePath: null,
    timeoutMs: 15, mutationTimeoutMs: 15, upstreamFetch: (async (_input, init) => new Promise<Response>((_resolve, reject) => { init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }); })) as typeof fetch };
  await assert.rejects(cloud0301Request(options, '/orders', 'POST', { cdk_code: key, session }), (error: unknown) => error instanceof Cloud0301Error && error.status === 504 && error.uncertain);
  await assert.rejects(cloud0301Request(options, '/ping', 'GET'), (error: unknown) => error instanceof Cloud0301Error && error.status === 504 && !error.uncertain);
  options.upstreamFetch = (async () => json({ error: 'unstructured', secret: options.apiSecret })) as typeof fetch;
  await assert.rejects(cloud0301Request(options, '/orders', 'POST', { cdk_code: key, session }), (error: unknown) => error instanceof Cloud0301Error && error.uncertain);
  for (const code of ['constructor', 'toString', '__proto__']) {
    options.upstreamFetch = (async () => json({ code, message: `${options.apiSecret} ${session.accessToken}` }, 409, { 'Retry-After': '8' })) as typeof fetch;
    const error = await cloud0301Request(options, '/orders', 'POST', { cdk_code: key, session }); assert.equal(typeof error.payload.message, 'string'); assert.equal(error.retryAfter, '8'); assert.equal(JSON.stringify(error.payload).includes('private'), false);
    options.upstreamFetch = (async () => json({ order: order('client-id', { reason_code: code }), duplicate: false })) as typeof fetch;
    const success = await cloud0301Request(options, '/orders', 'POST', { cdk_code: key, session }); assert.equal(typeof (success.payload.order as Cloud0301Order).message, 'string');
  }
});
