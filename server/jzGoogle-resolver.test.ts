import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { createApp } from './app.js';

const key = 'Old-Jz-Key';
const card = { valid: true, status: 0, statusDesc: 'unused', message: 'valid', productId: 'oai.chatgpt.plus' };
const json = (data: unknown, status = 200, headers?: Record<string, string>) => new Response(JSON.stringify(data), { status, headers });

async function start(t: test.TestContext, upstream: typeof fetch, extra: NodeJS.ProcessEnv = {}) {
  const server = createServer(createApp({ env: { REDEEMGPT_API_BASE_URL: 'disabled', JZ_GOOGLE_API_BASE_URL: 'https://jz.example', ...extra }, fetch: upstream }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); }));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}
const resolveKey = (url: string) => fetch(`${url}/api/card/resolve`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ card_key: ` ${key} ` }) });

test('JZ resolver verifies legacy keys with no authorization and opens the correct workspace', async t => {
  const calls: string[] = [];
  const url = await start(t, async (input, init) => {
    calls.push(String(input));
    assert.equal(new URL(String(input)).pathname, '/api/v1/verify-cardkey');
    assert.deepEqual(JSON.parse(String(init?.body)), { cardKey: key });
    assert.equal(new Headers(init?.headers).get('Authorization'), null);
    return json({ code: 0, message: 'success', data: card });
  });
  const config = await (await fetch(`${url}/api/config`)).json();
  assert.equal(config.providers.jzgoogle.configured, true);
  const response = await resolveKey(url);
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).data, { provider: 'jzgoogle', vendor: 'chatgpt', card: { ...card, statusDesc: 'Не использован', message: 'valid' } });
  assert.equal(calls.length, 1);
});

test('JZ ownership remains recognizable for consumed keys', async t => {
  const used = { ...card, valid: false, status: 2 };
  const url = await start(t, async () => json({ code: 0, message: 'success', data: used }));
  const result = await (await resolveKey(url)).json();
  assert.equal(result.data.provider, 'jzgoogle');
  assert.equal(result.data.card.status, 2);
});

test('JZ missing keys never authorize activation', async t => {
  const url = await start(t, async () => json({ code: 0, message: 'success', data: { ...card, valid: false, status: -1 } }));
  assert.equal((await (await resolveKey(url)).json()).code, 10002);
});

test('unrelated supplier outages cannot block a positively verified JZ key', async t => {
  const url = await start(t, async input => {
    if (new URL(String(input)).hostname === 'redeem.example') throw new Error('offline');
    return json({ code: 0, message: 'success', data: card });
  }, { REDEEMGPT_API_BASE_URL: 'https://redeem.example' });
  assert.equal((await (await resolveKey(url)).json()).data.provider, 'jzgoogle');
});

test('the provider resolver refuses keys claimed by two suppliers', async t => {
  const url = await start(t, async input => {
    if (new URL(String(input)).hostname === 'redeem.example') return json({ success: true, code: 'activation.ready', msg: 'ready', data: {
      cdkey: key, gift_name: 'Plus', service_product: 'gptplus', app: 'gpt', use_status: 0,
      status_code: 'activation.ready', status_hint: '', account: '', completed_at: '', in_cooldown: false, cooldown_remaining: 0,
    } });
    return json({ code: 0, message: 'success', data: card });
  }, { REDEEMGPT_API_BASE_URL: 'https://redeem.example' });
  const response = await resolveKey(url);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, 'AMBIGUOUS_PROVIDER');
});
