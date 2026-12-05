import assert from 'node:assert/strict';
import { createServer, request, type RequestListener, type Server } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { API_PATHS, createApp } from './app.js';

const key = '550E8400-E29B-41D4-A716-446655440000';
const accountId = key.toLowerCase();
const taskId = '0f8a6d64-1d4a-4a53-9cc7-1d3a728d26fd';
const card = {
  card_key: key, vendor: 'claude', alias: 'Pro', specified_account: null,
  used_account_identifier: null, status: 0, status_text: '可用', available: true, used_at: null,
};
const task = { id: taskId, status: 'queued', status_text: '任务排队中', plan: 'Pro', queue_position: 1 };
const fixtures: Record<string, { body: object; data: unknown }> = {
  '/api/card/inventory': { body: { vendor: 'claude' }, data: [{ name: 'Pro', level: 'high', count: 20 }] },
  '/api/card/check': { body: { card_key: key, vendor: 'claude' }, data: { status_text: '可用', available: true, plan: 'Pro', task_id: null } },
  '/api/card/batch-query': { body: { card_keys: [key] }, data: [card] },
  '/api/card/account-query': { body: { account: 'user@example.com' }, data: [] },
  '/api/card/disable': { body: { card_key: key }, data: { ...card, status: 2, available: false } },
  '/api/task/inspect-chatgpt': { body: { access_token: 'private-access-token' }, data: { id: accountId, identifier: 'user@example.com', plan: 'plus', inspection_key: 'private-inspection' } },
  '/api/task/inspect-claude': { body: { id: accountId }, data: { id: accountId, identifier: accountId, inspection_key: 'private-inspection' } },
  '/api/task/inspect-grok': { body: { id: accountId }, data: { id: accountId, identifier: accountId, inspection_key: 'private-inspection' } },
  '/api/task/create': { body: { vendor: 'claude', card_key: key, inspection_key: 'private-inspection' }, data: task },
  '/api/task/query': { body: { task_id: taskId }, data: task },
  '/api/task/repair': { body: { vendor: 'claude', task_id: taskId, card_key: key, credential: 'private-session-key' }, data: { status_text: '充值成功', result: {} } },
};

async function start(handler: RequestListener) {
  const server = createServer(handler);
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

// Node fetch derives Host from the URL. HTTP request lets routing tests supply it explicitly.
function requestHost(url: string, host: string, headers: Record<string, string> = {}, method = 'GET') {
  return new Promise<Response>((resolve, reject) => {
    const pending = request(url, { method, headers: { ...headers, Host: host } }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => {
        const responseHeaders = new Headers();
        for (const [name, value] of Object.entries(response.headers)) {
          for (const entry of Array.isArray(value) ? value : value === undefined ? [] : [value]) responseHeaders.append(name, entry);
        }
        resolve(new Response(Buffer.concat(chunks), { status: response.statusCode, headers: responseHeaders }));
      });
    });
    pending.on('error', reject);
    pending.end();
  });
}

async function post(url: string, path: string, body: object) {
  return fetch(`${url}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

test('public configuration ignores obsolete CAPTCHA settings; unconfigured service is explicit', async (t) => {
  const { server, url } = await start(createApp({ env: { JZ_GOOGLE_API_BASE_URL: 'disabled',
    REDEEMGPT_API_BASE_URL: 'disabled',
    CAPTCHA_SCENE_ID: 'public-scene', CAPTCHA_PREFIX: 'public-prefix', CAPTCHA_REGION: 'cn', CAPTCHA_ENCRYPTED: 'true',
    CAPTCHA_SECRET: 'private-secret', CLIENT_VERSION: '1.0.0.0',
  } }));
  t.after(() => stop(server));
  const config = await (await fetch(`${url}/api/config`)).json();
  assert.deepEqual(config, { configured: false, providers: { rainbow: { configured: false }, redeemgpt: { configured: false }, exchange: { configured: false, batchConfigured: false }, cloud0301: { configured: false }, jzgoogle: { configured: false } }, clientVersion: '1.0.0.0' });
  const response = await post(url, '/api/card/inventory', { vendor: 'claude' });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { code: 'NOT_CONFIGURED', msg: 'Оператор сайта ещё не подключил сервис активации.', data: null });
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('only the eleven supported Rainbow POST routes can reach the upstream', async (t) => {
  let calls = 0;
  const { server, url } = await start(createApp({ env: { JZ_GOOGLE_API_BASE_URL: 'disabled', API_BASE_URL: 'http://127.0.0.1:1' }, fetch: async () => { calls += 1; throw new Error('unexpected'); } }));
  t.after(() => stop(server));
  assert.equal(API_PATHS.length, 11);
  const unknown = await post(url, '/api/private/admin', {});
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.json()).code, 90006);
  const wrongMethod = await fetch(`${url}/api/card/inventory`);
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'POST');
  const injected = await post(url, '/api/card/inventory', { vendor: 'claude', target: 'https://other-service.test' });
  assert.equal(injected.status, 400);
  const query = await post(url, '/api/card/inventory?target=https://other-service.test', { vendor: 'claude' });
  assert.equal(query.status, 400);
  assert.equal(calls, 0);
});

test('removed CAPTCHA route and fields cannot reach the upstream', async (t) => {
  let calls = 0;
  const { server, url } = await start(createApp({ env: { JZ_GOOGLE_API_BASE_URL: 'disabled', API_BASE_URL: 'https://configured.example' }, fetch: async () => { calls += 1; throw new Error('unexpected'); } }));
  t.after(() => stop(server));
  for (const response of [await fetch(`${url}/api/captcha/init`), await post(url, '/api/captcha/init', {})]) {
    assert.equal(response.status, 404);
    assert.equal((await response.json()).code, 90006);
  }
  for (const path of ['/api/card/check', '/api/card/batch-query', '/api/card/account-query', '/api/card/disable', '/api/task/create', '/api/card/resolve']) {
    const body = path === '/api/card/resolve' ? { card_key: key } : fixtures[path]!.body;
    const response = await post(url, path, { ...body, captcha_verify_param: 'obsolete-token' });
    assert.equal(response.status, 400, path);
    assert.equal((await response.json()).code, 90004, path);
  }
  assert.equal(calls, 0);
});

test('all eleven operations forward their exact JSON body and server configured version', async (t) => {
  const seen: { path: string; body: unknown; version: string | undefined }[] = [];
  const upstream = await start(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += String(chunk);
    seen.push({ path: req.url!, body: JSON.parse(raw), version: req.headers['x-client-version'] as string | undefined });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ code: 0, msg: 'success', data: fixtures[req.url!]!.data }));
  });
  const proxy = await start(createApp({ env: { JZ_GOOGLE_API_BASE_URL: 'disabled', API_BASE_URL: upstream.url, CLIENT_VERSION: '1.0.0.0' } }));
  t.after(async () => { await stop(proxy.server); await stop(upstream.server); });
  for (const path of API_PATHS) {
    const fixture = fixtures[path]!;
    const response = await post(proxy.url, path, fixture.body);
    assert.equal(response.status, 200, path);
    assert.deepEqual(await response.json(), { code: 0, msg: 'success', data: fixture.data }, path);
  }
  assert.equal(seen.length, 11);
  for (const entry of seen) {
    assert.deepEqual(entry.body, fixtures[entry.path]!.body);
    assert.equal(entry.version, '1.0.0.0');
  }
});

test('upstream business code is preserved and success envelopes require the documented data shape', async (t) => {
  let payload: unknown = { code: 11508, msg: '任务处理中', data: null };
  const upstreamFetch: typeof fetch = async () => new Response(JSON.stringify(payload), { headers: { 'Content-Type': 'application/json' } });
  const { server, url } = await start(createApp({ env: { JZ_GOOGLE_API_BASE_URL: 'disabled', API_BASE_URL: 'https://configured.example' }, fetch: upstreamFetch }));
  t.after(() => stop(server));
  const business = await post(url, '/api/task/create', fixtures['/api/task/create']!.body);
  assert.equal(business.status, 200);
  assert.deepEqual(await business.json(), payload);
  payload = { code: '0', msg: 'success', data: [] };
  const wrongCode = await post(url, '/api/card/inventory', { vendor: 'claude' });
  assert.equal(wrongCode.status, 502);
  payload = { code: 0, msg: 'success', data: { id: taskId, status: 'surprise' } };
  const malformedTask = await post(url, '/api/task/create', fixtures['/api/task/create']!.body);
  assert.equal(malformedTask.status, 502);
  const error = await malformedTask.json();
  assert.equal(error.code, 'UPSTREAM_INVALID_RESPONSE');
  assert.equal(error.uncertain, true);
});

test('timeouts of mutations are marked uncertain and are never automatically retried', async (t) => {
  let calls = 0;
  const hangingFetch: typeof fetch = async (_input, init) => {
    calls += 1;
    return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('timeout')), { once: true }));
  };
  const { server, url } = await start(createApp({ env: { JZ_GOOGLE_API_BASE_URL: 'disabled', API_BASE_URL: 'https://configured.example' }, timeoutMs: 15, fetch: hangingFetch }));
  t.after(() => stop(server));
  for (const path of ['/api/task/create', '/api/task/repair', '/api/card/disable']) {
    const response = await post(url, path, fixtures[path]!.body);
    assert.equal(response.status, 504);
    const payload = await response.json();
    assert.equal(payload.code, 'UPSTREAM_TIMEOUT');
    assert.equal(payload.uncertain, true);
  }
  const response = await post(url, '/api/task/query', fixtures['/api/task/query']!.body);
  assert.equal((await response.json()).uncertain, undefined);
  assert.equal(calls, 4);
});

test('invalid credentials and mixed account fields are rejected before forwarding', async (t) => {
  let calls = 0;
  const { server, url } = await start(createApp({ env: { JZ_GOOGLE_API_BASE_URL: 'disabled', API_BASE_URL: 'https://configured.example' }, fetch: async () => { calls += 1; throw new Error('unexpected'); } }));
  t.after(() => stop(server));
  for (const [path, body] of [
    ['/api/task/inspect-claude', { id: 'not-a-uuid' }],
    ['/api/task/inspect-chatgpt', { id: accountId, access_token: 'token' }],
    ['/api/card/batch-query', { card_keys: Array(101).fill(key) }],
    ['/api/task/repair', { ...fixtures['/api/task/repair']!.body, vendor: 'chatgpt' }],
  ] as const) {
    const response = await post(url, path, body);
    assert.equal(response.status, 400, path);
    assert.equal((await response.json()).code, 90004, path);
  }
  assert.equal(calls, 0);
});

test('Rainbow responses retain documented fields and Retry-After while rejecting oversized upstream bodies', async (t) => {
  let response = new Response(JSON.stringify({ code: 0, msg: 'success', data: { ...fixtures['/api/card/check']!.data as object, access_token: 'private', inspection_key: 'private' } }), { headers: { 'Retry-After': '12' } });
  const { server, url } = await start(createApp({ env: { JZ_GOOGLE_API_BASE_URL: 'disabled', API_BASE_URL: 'https://configured.example' }, fetch: async () => response }));
  t.after(() => stop(server));
  const checked = await post(url, '/api/card/check', fixtures['/api/card/check']!.body);
  assert.equal(checked.headers.get('retry-after'), '12');
  assert.deepEqual((await checked.json()).data, fixtures['/api/card/check']!.data);
  response = new Response(JSON.stringify({ code: 0, msg: 'success', data: { ...task, extra: 'x'.repeat(1_048_577) } }));
  const created = await post(url, '/api/task/create', fixtures['/api/task/create']!.body);
  assert.equal(created.status, 502);
  assert.equal((await created.json()).uncertain, true);
});

test('all API parsers return 413 for oversized JSON and omit credentials from errors', async (t) => {
  let calls = 0;
  const { server, url } = await start(createApp({ env: { JZ_GOOGLE_API_BASE_URL: 'disabled', API_BASE_URL: 'https://configured.example' }, fetch: async () => { calls += 1; throw new Error('unexpected'); } }));
  t.after(() => stop(server));
  for (const path of ['/api/task/inspect-chatgpt', '/api/providers/redeemgpt/activate', '/api/providers/exchange/recharge/create-task']) {
    const response = await post(url, path, { secret: 'private-session-identifier', padding: 'x'.repeat(65_536) });
    assert.equal(response.status, 413, path);
    assert.equal((await response.text()).includes('private-session-identifier'), false);
  }
  assert.equal(calls, 0);
});

test('production fallback serves navigation but returns 404 for missing assets and blocks framing', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'activation-static-'));
  await writeFile(join(directory, 'index.html'), '<!doctype html><title>Audit fixture</title>');
  const { server, url } = await start(createApp({ distPath: directory }));
  t.after(async () => { await stop(server); await rm(directory, { recursive: true }); });
  const home = await fetch(url);
  assert.equal(home.status, 200);
  assert.equal(home.headers.get('x-frame-options'), 'DENY');
  assert.match(home.headers.get('content-security-policy')!, /frame-ancestors 'none'/);
  assert.equal((await fetch(`${url}/assets/missing.js`, { headers: { Accept: '*/*' } })).status, 404);
  const navigation = await fetch(`${url}/activation`, { headers: { Accept: 'text/html' } });
  assert.equal(navigation.status, 200);
  assert.match(await navigation.text(), /Audit fixture/);
});

test('tutorial host and local preview select the tutorial entry while assets and API remain available', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'activation-tutorial-'));
  await mkdir(join(directory, 'tutorial'));
  await mkdir(join(directory, 'assets'));
  await writeFile(join(directory, 'index.html'), '<!doctype html><title>Activation fixture</title>');
  await writeFile(join(directory, 'tutorial/index.html'), '<!doctype html><title>Tutorial fixture</title>');
  await writeFile(join(directory, 'assets/tutorial.js'), 'console.log("tutorial asset")');
  const { server, url } = await start(createApp({ distPath: directory, env: { JZ_GOOGLE_API_BASE_URL: 'disabled', REDEEMGPT_API_BASE_URL: 'disabled' } }));
  t.after(async () => { await stop(server); await rm(directory, { recursive: true }); });
  for (const path of ['/', '/instructions', '/index.html']) {
    const tutorial = await requestHost(`${url}${path}`, 'Tutorial.Subzy.Store.:3001', { Accept: 'text/html' });
    assert.equal(tutorial.status, 200);
    assert.match(await tutorial.text(), /Tutorial fixture/);
    assert.equal(tutorial.headers.get('x-frame-options'), 'DENY');
  }
  for (const path of ['/tutorial', '/tutorial/', '/tutorial/index.html', '/tutorial/chatgpt']) {
    const preview = await fetch(`${url}${path}`, { headers: { Accept: 'text/html' } });
    assert.equal(preview.status, 200, path);
    assert.match(await preview.text(), /Tutorial fixture/, path);
  }
  const activation = await requestHost(url, 'activate.subzy.store', { 'X-Forwarded-Host': 'tutorial.subzy.store' });
  assert.match(await activation.text(), /Activation fixture/);
  const asset = await requestHost(`${url}/assets/tutorial.js`, 'tutorial.subzy.store');
  assert.equal(asset.status, 200);
  assert.match(await asset.text(), /tutorial asset/);
  assert.equal((await requestHost(`${url}/assets/missing.js`, 'tutorial.subzy.store')).status, 404);
  assert.equal((await requestHost(`${url}/api/missing`, 'tutorial.subzy.store')).status, 404);
  const api = await requestHost(`${url}/api/config`, 'tutorial.subzy.store');
  assert.equal(api.status, 200);
  assert.equal((await api.json()).configured, false);
  assert.equal((await requestHost(url, 'tutorial.subzy.store', {}, 'HEAD')).status, 200);
  assert.equal((await requestHost(`${url}/index.html`, 'tutorial.subzy.store', {}, 'HEAD')).status, 200);
});

test('custom tutorial domain overrides the default and a missing tutorial build returns 404', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'activation-custom-tutorial-'));
  await mkdir(join(directory, 'tutorial'));
  await writeFile(join(directory, 'index.html'), '<!doctype html><title>Activation fixture</title>');
  await writeFile(join(directory, 'tutorial/index.html'), '<!doctype html><title>Tutorial fixture</title>');
  const { server, url } = await start(createApp({ distPath: directory, env: { JZ_GOOGLE_API_BASE_URL: 'disabled', TUTORIAL_DOMAIN: ' Docs.Example.com. ' } }));
  t.after(async () => { await stop(server); await rm(directory, { recursive: true }); });
  const custom = await requestHost(url, 'docs.example.com', { Accept: 'text/html' });
  assert.match(await custom.text(), /Tutorial fixture/);
  const oldHost = await requestHost(url, 'tutorial.subzy.store', { Accept: 'text/html' });
  assert.match(await oldHost.text(), /Activation fixture/);
  await rm(join(directory, 'tutorial'), { recursive: true });
  assert.equal((await requestHost(url, 'docs.example.com', { Accept: 'text/html' })).status, 404);
  assert.equal((await requestHost(`${url}/index.html`, 'docs.example.com')).status, 404);
  assert.equal((await fetch(`${url}/tutorial/`, { headers: { Accept: 'text/html' } })).status, 404);
});

test('Rainbow inspection and task queries cannot return a different requested identity', async (t) => {
  const { server, url } = await start(createApp({ env: { JZ_GOOGLE_API_BASE_URL: 'disabled', API_BASE_URL: 'https://configured.example' }, fetch: async input => {
    const path = new URL(String(input)).pathname;
    return new Response(JSON.stringify({ code: 0, msg: 'success', data: path.endsWith('/query')
      ? { ...task, id: 'another-task' } : { id: '550e8400-e29b-41d4-a716-446655440001', identifier: 'another-account', inspection_key: 'private' } }));
  } }));
  t.after(() => stop(server));
  for (const path of ['/api/task/query', '/api/task/inspect-claude', '/api/task/inspect-grok']) {
    const response = await post(url, path, fixtures[path]!.body);
    assert.equal(response.status, 502);
    assert.equal((await response.json()).code, 'UPSTREAM_INVALID_RESPONSE');
  }
});
