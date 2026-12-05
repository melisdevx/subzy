import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import express from 'express';
import { registerJzGoogleRoutes } from './jzGoogle.js';

const products = ['oai.chatgpt.plus', 'oai.chatgpt.prolite', 'oai.chatgpt.pro'];
const cardKey = 'Legacy-Product-Card';
const accountSession = '11111111-2222-4333-8444-555555555555';
const json = (data: unknown) => new Response(JSON.stringify({ code: 0, message: 'success', data }), {
  headers: { 'Content-Type': 'application/json' },
});

async function fixture(t: TestContext, upstreamFetch: typeof fetch) {
  const directory = await mkdtemp(join(tmpdir(), 'jz-product-tools-'));
  const storePath = join(directory, 'ledger.json');
  const app = express();
  app.use(express.json());
  registerJzGoogleRoutes(app, { baseUrl: 'https://mock.test/api/v1', storePath, upstreamFetch, timeoutMs: 1_000, mutationTimeoutMs: 1_000 });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { storePath, async request(path: string, body: unknown) {
    const response = await fetch(`http://127.0.0.1:${address.port}/api/providers/jzgoogle${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as Record<string, any> };
  } };
}

test('JZ Google tools accept all three known products with their required card states', async t => {
  for (const productId of products) for (const kind of ['recycle', 'cancel-queue']) {
    await t.test(`${productId} ${kind}`, async child => {
      const calls: string[] = [];
      const f = await fixture(child, async input => {
        const path = new URL(String(input)).pathname;
        calls.push(path);
        return path.endsWith('/verify-cardkey')
          ? json({ valid: kind === 'recycle', status: kind === 'recycle' ? 0 : 3, productId })
          : json(kind === 'recycle' ? { newCardKey: 'Replacement-Product-Card' } : { cancelled: true });
      });
      const result = await f.request(`/cardkey/${kind}`, { cardKey, confirmed: true });
      assert.equal(result.status, 200);
      assert.equal(result.body.code, 0);
      assert.deepEqual(calls, ['/api/v1/verify-cardkey', `/api/v1/cardkey/${kind}`]);
    });
  }
});

test('JZ redemption accepts Plus and rejects Pro variants before mutation', async t => {
  for (const productId of products) await t.test(productId, async child => {
    let mutations = 0;
    const f = await fixture(child, async input => {
      if (String(input).endsWith('/verify-cardkey')) return json({ valid: true, status: 0, productId });
      mutations++;
      return json({ success: true, recordId: 123, expiresDate: null });
    });
    const result = await f.request('/redeem', { cardKey, accountSession });
    assert.equal(result.status, productId === products[0] ? 200 : 409);
    assert.equal(result.body.code, productId === products[0] ? 0 : 'UNSUPPORTED_PRODUCT');
    assert.equal(mutations, productId === products[0] ? 1 : 0);
  });
});

test('JZ unknown products cannot dispatch any mutation', async t => {
  for (const path of ['/redeem', '/cardkey/recycle', '/cardkey/cancel-queue']) await t.test(path, async child => {
    let mutations = 0;
    const f = await fixture(child, async input => {
      if (String(input).endsWith('/verify-cardkey')) return json({ valid: true, status: path.endsWith('cancel-queue') ? 3 : 0, productId: 'oai.chatgpt.unknown' });
      mutations++;
      return json({ success: true, cancelled: true, newCardKey: 'replacement' });
    });
    const result = await f.request(path, path === '/redeem' ? { cardKey, accountSession } : { cardKey, confirmed: true });
    assert.equal(result.status, 409);
    assert.equal(result.body.code, 'UNSUPPORTED_PRODUCT');
    assert.equal(mutations, 0);
  });
});

test('JZ recycle cannot mark a normalized copy of the old key as a successful replacement', async t => {
  let mutations = 0;
  const f = await fixture(t, async input => {
    if (String(input).endsWith('/verify-cardkey')) return json({ valid: true, status: 0, productId: products[0] });
    mutations++;
    return json({ newCardKey: ` ${cardKey.toUpperCase()} ` });
  });
  const result = await f.request('/cardkey/recycle', { cardKey, confirmed: true });
  assert.equal(result.status, 502);
  assert.equal(result.body.uncertain, true);
  const status = await f.request('/operations/status', { cardKey });
  assert.equal(status.body.data.operation.phase, 'uncertain');
  assert.equal(status.body.data.uncertain, true);
  const store = JSON.parse(await readFile(f.storePath, 'utf8'));
  assert.equal(Object.values(store.entries).some((entry: any) => entry.newCardKey !== undefined), false);
  const retry = await f.request('/cardkey/recycle', { cardKey, confirmed: true });
  assert.equal(retry.status, 409);
  assert.equal(mutations, 1);
});
