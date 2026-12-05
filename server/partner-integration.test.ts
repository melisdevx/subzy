import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createApp } from './app.js';

test('partner app resolves CDK, reconciles lost submission and protects Stripe and invoice by owner', async t => {
  const owner = randomUUID();
  const key = randomUUID();
  const id = 'a'.repeat(32);
  const directory = await mkdtemp(join(tmpdir(), 'partner-integration-'));
  const request = { code: 'Synthetic-CDK', credential: { mode: 'session', session: '{"sessionToken":"synthetic-session"}' },
    consent: true, confirmed: true };
  const state = { id, status: 'requires_verification' };
  const historyItem = { ...state, created_at: '2026-10-01T12:00:00Z' };
  let posted = false;
  let stripeCompleted = false;
  const server = createServer(createApp({ env: {
    REDEEMGPT_API_BASE_URL: 'disabled', JZ_GOOGLE_API_BASE_URL: 'disabled',
    PARTNER_API_ORIGIN: 'https://partner.example', PARTNER_API_KEY: 'synthetic-key',
    PARTNER_API_SECRET: 'synthetic-secret', PARTNER_STORE_PATH: directory, PARTNER_ADMIN_TOKEN: 'synthetic-admin',
  }, fetch: async (url, init) => {
    const target = new URL(String(url));
    const path = target.pathname.replace('/api/v1/partner', '');
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('X-API-Secret'), 'synthetic-secret');
    assert.equal(headers.has('X-Partner-Owner'), false);
    switch (path) {
      case '/cdk/preview': return Response.json({ available: true, product: 'gpt', plan: 'plus' });
      case '/account/preflight': {
        const sent = JSON.parse(String(init?.body));
        if (sent.code === 'Object-CDK') assert.equal(sent.credential.session, '{"2":0,"1":9007199254740993,"sessionToken":"synthetic-session"}');
        return Response.json({ eligible: true, product: 'gpt', plan: 'plus', credential: request.credential });
      }
      case '/activations':
        if (init?.method === 'GET') return Response.json({ items: [historyItem], next_cursor: 'page+2' });
        assert.equal(headers.get('Idempotency-Key'), key);
        assert.deepEqual(JSON.parse(String(init?.body)), request);
        posted = true;
        throw new Error('simulated lost response');
      case '/activations/by-request':
        assert.equal(headers.get('Idempotency-Key'), key);
        assert.equal(posted, true);
        return Response.json(state);
      case '/activations/query': return Response.json({ items: [state, null, state] });
      case '/activations/' + id: return Response.json({ ...state, status: stripeCompleted ? 'completed' : state.status });
      case '/activations/' + id + '/stripe':
        return Response.json({ paymentIntentId: 'pi_synthetic', publishableKey: 'pk_test_synthetic', clientSecret: 'pi_synthetic_secret_value',
          expiresAt: Date.now() + 60_000, serverTime: Date.now(), serverElapsed: 10, challenge_token: 'synthetic-challenge' });
      case '/activations/' + id + '/stripe/complete':
        assert.deepEqual(JSON.parse(String(init?.body)), { challenge_token: 'synthetic-challenge' });
        stripeCompleted = true;
        return Response.json({ granted: true });
      case '/activations/' + id + '/invoice':
        return Response.json({ id, invoice_url: 'https://invoice.stripe.com/i/synthetic' });
      default:
        throw new Error('Unexpected supplier operation: ' + path);
    }
  } }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    await rm(directory, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = 'http://127.0.0.1:' + address.port;
  const call = (path: string, body?: unknown, extra: Record<string, string> = {}) =>
    fetch(origin + '/api/providers/partner' + path, { method: body === undefined ? 'GET' : 'POST',
      headers: { 'X-Partner-Owner': owner, 'Content-Type': 'application/json', ...extra },
      body: body === undefined ? undefined : JSON.stringify(body) });

  const resolved = await fetch(origin + '/api/card/resolve', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ card_key: request.code }) });
  assert.equal((await resolved.json()).data.provider, 'partner');
  const preflight = await call('/account/preflight', request);
  assert.deepEqual(await preflight.json(), { eligible: true, product: 'gpt', plan: 'plus' });
  const rawPreflight = (body: string) => fetch(origin + '/api/providers/partner/account/preflight', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Partner-Owner': owner }, body,
  });
  const objectInput = '{"code":"Object-CDK","credential":{"mode":"session","session":{ "2":0, "1":9007199254740993, "sessionToken":"synthetic-session" }},"consent":true,"confirmed":true}';
  assert.equal((await rawPreflight(objectInput)).status, 200);
  assert.equal((await rawPreflight(objectInput.replace('"mode":"session"', '"mode":"other","mode":"session"'))).status, 400);
  const attempt = { 'Idempotency-Key': key };
  assert.equal((await call('/activations', request, attempt)).status, 503);
  assert.equal((await call('/activations', { ...request, code: 'Other-CDK' }, attempt)).status, 409);
  assert.equal((await call('/activations/by-request', undefined, { ...attempt, 'X-Partner-Owner': randomUUID() })).status, 404);
  assert.deepEqual(await (await call('/activations/by-request', undefined, attempt)).json(), state);
  const path = '/activations/' + id;
  for (const route of [path, path + '/stripe', path + '/invoice']) {
    assert.equal((await call(route, undefined, { 'X-Partner-Owner': randomUUID() })).status, 404);
  }
  const stripe = await call(path + '/stripe');
  assert.equal(stripe.headers.get('Cache-Control'), 'no-store');
  const challenge = await stripe.json();
  assert.equal(challenge.params.challenge_token, undefined);
  const completion = { attemptRef: challenge.attemptRef };
  assert.deepEqual(await (await call(path + '/stripe/complete', completion)).json(), { granted: true });
  assert.equal((await call(path + '/stripe/complete', completion)).status, 409);
  assert.equal((await (await call(path)).json()).status, 'completed');
  assert.equal((await (await call(path + '/invoice')).json()).invoice_url, 'https://invoice.stripe.com/i/synthetic');
  assert.equal((await call('/activations')).status, 403);
  const admin = { Authorization: 'Bearer synthetic-admin' };
  assert.deepEqual(await (await call('/activations?cursor=page%2B2', undefined, admin)).json(), { items: [historyItem], next_cursor: 'page+2' });
  assert.deepEqual(await (await call('/activations/query', { ids: [id, 'b'.repeat(32), id] }, admin)).json(), { items: [state, null, state] });
  for (const file of await readdir(directory)) {
    assert.doesNotMatch(await readFile(join(directory, file), 'utf8'), /synthetic-session|Synthetic-CDK|synthetic-challenge/);
  }
});

test('partner proxy validates read responses and rejects duplicate batch fields', async t => {
  const owner = randomUUID();
  const id = 'a'.repeat(32);
  const otherId = 'b'.repeat(32);
  const directory = await mkdtemp(join(tmpdir(), 'partner-read-contract-'));
  await writeFile(join(directory, 'activation-' + id), createHash('sha256').update(owner).digest('hex'), { mode: 0o600 });
  let upstreamReply: object;
  let calls = 0;
  const mockPaths = new Set(['/activations', '/activations/query', '/account/preflight', '/activations/' + id + '/invoice']);
  const server = createServer(createApp({ env: {
    REDEEMGPT_API_BASE_URL: 'disabled', JZ_GOOGLE_API_BASE_URL: 'disabled',
    PARTNER_API_ORIGIN: 'https://partner.example', PARTNER_API_KEY: 'synthetic-key',
    PARTNER_API_SECRET: 'synthetic-secret', PARTNER_STORE_PATH: directory, PARTNER_ADMIN_TOKEN: 'synthetic-admin',
  }, fetch: async (url, init) => {
    const path = new URL(String(url)).pathname.slice('/api/v1/partner'.length);
    assert.ok(mockPaths.has(path));
    assert.notEqual(init?.method === 'POST' ? path : '', '/activations');
    calls++;
    return Response.json(upstreamReply);
  } }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    await rm(directory, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const call = (path: string, body?: string) => fetch('http://127.0.0.1:' + address.port + '/api/providers/partner' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'X-Partner-Owner': owner, 'Content-Type': 'application/json', Authorization: 'Bearer synthetic-admin' },
    body,
  });
  async function invalid(reply: object, path: string, body?: string) {
    upstreamReply = reply;
    const response = await call(path, body);
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: 'invalid_response' });
  }

  const invoice = '/activations/' + id + '/invoice';
  const link = 'https://pay.openai.com/invoice/synthetic';
  upstreamReply = { id, invoice_url: link };
  assert.deepEqual(await (await call(invoice)).json(), { id, invoice_url: link });
  await invalid({ id: otherId, invoice_url: link }, invoice);
  await invalid({ invoice_url: link }, invoice);
  await invalid({ id, invoice_url: 'https://pay.openai.com.example/invoice/synthetic' }, invoice);
  await invalid({ id, invoice_url: 'https://pay.openai.com:443/invoice/synthetic' }, invoice);
  await invalid({ id, invoice_url: link, final_amount_minor: '123' }, invoice);

  const item = { id, status: 'completed', created_at: '2026-10-01T12:00:00Z' };
  const other = { ...item, id: otherId };
  const lookup = '/activations/query';
  const ids = JSON.stringify({ ids: [id, otherId, id] });
  upstreamReply = { items: [item, null, item] };
  assert.deepEqual(await (await call(lookup, ids)).json(), upstreamReply);
  await invalid({ items: [other, item, item] }, lookup, ids);
  const before = calls;
  assert.equal((await call(lookup, '{"ids":["' + id + '"],"\\u0069ds":["' + otherId + '"]}')).status, 400);
  assert.equal(calls, before);

  const history = '/activations?limit=1';
  upstreamReply = { items: [item], next_cursor: 'opaque-cursor' };
  assert.deepEqual(await (await call(history)).json(), upstreamReply);
  await invalid({ items: [item, other] }, history);
  await invalid({ items: [item, item] }, '/activations?limit=2');
  await invalid({ items: [{ ...item, created_at: 123 }] }, history);
  await invalid({ items: [item], next_cursor: 123 }, history);

  const body = JSON.stringify({ code: 'Synthetic-CDK', credential: { mode: 'session', session: '{"sessionToken":"synthetic"}' }, consent: true, confirmed: true });
  const eligible = { eligible: true, product: 'gpt', plan: 'plus' };
  upstreamReply = { ...eligible, upgrade_confirmation_required: true };
  assert.deepEqual(await (await call('/account/preflight', body)).json(), upstreamReply);
  await invalid({ ...eligible, eligible: 'false' }, '/account/preflight', body);
  await invalid({ ...eligible, quote: { currency: 'USD', amount_minor: '123' } }, '/account/preflight', body);
});
