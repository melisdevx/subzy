import assert from 'node:assert/strict';
import test from 'node:test';
import {
  JZ_GOOGLE_API_PATH, JzGoogleApiError, jzGoogleApi, jzGoogleProductName, jzGoogleRetrySeconds,
  jzGoogleStateLabel, jzGoogleStatusLabel, jzGoogleUsedTime, parseJzGoogleAccount, parseJzGoogleKeys,
} from './jzGoogleApi';

const accountId = '11111111-2222-4333-8444-555555555555';
const otherAccountId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const session = JSON.stringify({ account: { id: accountId, planType: 'free' }, user: { id: otherAccountId, email: 'customer@example.invalid' }, accessToken: 'private-session-token' });
const inventory = { available: 55, plusAvailable: 5, proliteAvailable: 0, proAvailable: 50, queued: 1, plusQueued: 1, proliteQueued: 0, proQueued: 0, todayConsumed: 3, maintenance: false };
const verification = { valid: true, status: 0, statusDesc: 'unused', productId: 'oai.chatgpt.plus' };
const card = { key: 'OLD-Key', state: 'used', channel: 'local', plan_type: 'oai.chatgpt.plus', email: null, account_id: accountId, used_at: '2026-10-21T01:00:00+00:00' };
const batch = { cardKey: 'OLD-Key', valid: false, status: 2, statusDesc: 'used', usedTime: '2026-10-21T01:00:00', externalEmail: null };
const redeemed = { success: true, recordId: 12345, expiresDate: null };
const operation = { kind: 'redeem', phase: 'uncertain', updatedAt: '2026-10-21T01:00:00Z', accountId };
const envelope = (payload: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const reply = (data: unknown, status = 200, headers: Record<string, string> = {}) => envelope({ code: 0, message: 'success', data }, status, headers);

async function withFetch(mock: typeof fetch, run: () => Promise<void>): Promise<void> {
  const original = globalThis.fetch;
  globalThis.fetch = mock;
  try { await run(); }
  finally { globalThis.fetch = original; }
}

async function apiError(run: () => unknown, expected: Partial<Pick<JzGoogleApiError, 'code' | 'status' | 'uncertain' | 'retryAfter' | 'traceId'>>, inspect?: (error: JzGoogleApiError) => void): Promise<void> {
  await assert.rejects(async () => run(), failure => {
    assert.ok(failure instanceof JzGoogleApiError);
    for (const [key, value] of Object.entries(expected)) assert.equal(failure[key as keyof JzGoogleApiError], value, key);
    inspect?.(failure);
    return true;
  });
}

test('JZ Google accounts use account.id rather than user.id and preserve the complete Session JSON', () => {
  assert.deepEqual(parseJzGoogleAccount(` ${accountId}\n`), { accountSession: accountId, accountId, email: '' });
  assert.deepEqual(parseJzGoogleAccount(` ${session}\n`), { accountSession: session, accountId, email: 'customer@example.invalid', plan: 'free' });
  assert.equal(parseJzGoogleAccount(JSON.stringify({ account: { id: accountId, email: ' fallback@example.invalid ' }, user: { id: 'not-an-account', email: ' ' } })).email, 'fallback@example.invalid');
  assert.equal(parseJzGoogleAccount(JSON.stringify({ account: { id: accountId }, user: { id: otherAccountId } })).accountId, accountId);
  for (const value of ['null', '[]', '{}', 'private-access-token', otherAccountId.toUpperCase(), JSON.stringify({ user: { id: accountId } }), JSON.stringify({ account: { id: 'invalid' }, user: { id: accountId } })]) {
    assert.throws(() => parseJzGoogleAccount(value));
  }
});

test('JZ Google key lists preserve legacy key values, trim and deduplicate, and enforce the batch limits', () => {
  assert.deepEqual(parseJzGoogleKeys(' OLD-Key,other;OLD-Key\n third '), ['OLD-Key', 'other', 'third']);
  assert.equal(parseJzGoogleKeys(Array.from({ length: 100 }, (_, i) => `legacy-${i}`).join('\n')).length, 100);
  for (const value of ['', ' ,;\n ', 'key with spaces', 'key\tvalue', 'x'.repeat(201), Array.from({ length: 101 }, (_, i) => `key-${i}`).join(',')]) {
    assert.throws(() => parseJzGoogleKeys(value));
  }
});

test('JZ Google labels retain unknown states and the legacy usedTime is interpreted as UTC', () => {
  assert.equal(jzGoogleProductName('oai.chatgpt.plus'), 'ChatGPT Plus');
  assert.equal(jzGoogleProductName('oai.chatgpt.prolite'), 'ChatGPT Pro 5x');
  assert.equal(jzGoogleProductName('oai.chatgpt.pro'), 'ChatGPT Pro 20x');
  assert.equal(jzGoogleStatusLabel(3), 'В исторической очереди');
  assert.equal(jzGoogleStateLabel('not_found'), 'Ключ не найден');
  for (const value of ['future-state', '__proto__', 'constructor', 'toString']) {
    assert.equal(jzGoogleStateLabel(value), `Неизвестное состояние (${value})`);
    assert.equal(jzGoogleProductName(value), value);
    assert.match(new JzGoogleApiError(400, { code: value, message: 'private upstream text' }).message, /Не удалось выполнить/);
  }
  assert.equal(jzGoogleStatusLabel(99), 'Неизвестный статус (99)');
  assert.equal(jzGoogleUsedTime(batch.usedTime), '2026-10-21T01:00:00Z');
  assert.equal(Date.parse(jzGoogleUsedTime(batch.usedTime)!), Date.UTC(2026, 9, 21, 1));
  for (const value of ['2026-10-21T01:00:00Z', '2026-10-21T01:00:00+05:00', '2026-10-21T01:00:00+0500']) assert.equal(jzGoogleUsedTime(value), value);
  for (const value of [null, undefined, '', 'not-a-date']) assert.equal(jzGoogleUsedTime(value), null);
});

test('JZ Google sends the seven supplier methods and two local recovery methods with exact payloads', async () => {
  const calls: { url: string; options: RequestInit; body: unknown; headers: Headers }[] = [];
  const data: Record<string, unknown> = {
    '/inventory-status': inventory, '/verify-cardkey': verification, '/cards/query': [card], '/cardkey/batch-status': [batch],
    '/redeem': redeemed, '/cardkey/recycle': { newCardKey: 'NEW-Key' }, '/cardkey/cancel-queue': { cancelled: true },
    '/operations/status': { operation, uncertain: true }, '/cardkey/recycle-result': { newCardKey: 'NEW-Key' },
  };
  await withFetch(async (path, options = {}) => {
    const url = String(path);
    calls.push({ url, options, body: options.body === undefined ? undefined : JSON.parse(String(options.body)), headers: new Headers(options.headers) });
    assert.ok(Object.hasOwn(data, url.slice(JZ_GOOGLE_API_PATH.length)), `Unexpected request ${url}`);
    return reply(data[url.slice(JZ_GOOGLE_API_PATH.length)]);
  }, async () => {
    assert.deepEqual(await jzGoogleApi.inventory(), inventory);
    assert.deepEqual(await jzGoogleApi.verify(' OLD-Key '), verification);
    assert.deepEqual(await jzGoogleApi.query([' OLD-Key ', 'OLD-Key']), [card]);
    assert.deepEqual(await jzGoogleApi.batchStatus([' OLD-Key ', 'OLD-Key']), [batch]);
    assert.deepEqual(await jzGoogleApi.redeem({ cardKey: ' OLD-Key ', accountSession: ` ${session}\n` }), redeemed);
    assert.deepEqual(await jzGoogleApi.recycle(' OLD-Key ', true), { newCardKey: 'NEW-Key' });
    assert.deepEqual(await jzGoogleApi.cancelQueue(' OLD-Key ', true), { cancelled: true });
    assert.deepEqual(await jzGoogleApi.operationStatus(' OLD-Key '), { operation, uncertain: true });
    assert.deepEqual(await jzGoogleApi.recycleResult(' OLD-Key '), { newCardKey: 'NEW-Key' });
  });
  assert.deepEqual(calls.map(call => [call.url.slice(JZ_GOOGLE_API_PATH.length), call.options.method, call.body]), [
    ['/inventory-status', 'GET', undefined], ['/verify-cardkey', 'POST', { cardKey: 'OLD-Key' }],
    ['/cards/query', 'POST', { keys: ['OLD-Key'] }], ['/cardkey/batch-status', 'POST', { cardKeys: ['OLD-Key'] }],
    ['/redeem', 'POST', { cardKey: 'OLD-Key', accountSession: session }],
    ['/cardkey/recycle', 'POST', { cardKey: 'OLD-Key', confirmed: true }], ['/cardkey/cancel-queue', 'POST', { cardKey: 'OLD-Key', confirmed: true }],
    ['/operations/status', 'POST', { cardKey: 'OLD-Key' }], ['/cardkey/recycle-result', 'POST', { cardKey: 'OLD-Key' }],
  ]);
  for (const call of calls) {
    assert.match(call.url, /^\/api\/providers\/jzgoogle\//);
    assert.doesNotMatch(call.url, /OLD-Key|private-session-token|customer@|accountSession|\?/);
    assert.equal(call.options.credentials, 'same-origin');
    assert.equal(call.options.cache, 'no-store');
    assert.ok(call.options.signal instanceof AbortSignal);
    for (const header of ['Authorization', 'X-Api-Key', 'X-Signature', 'Cookie']) assert.equal(call.headers.has(header), false);
    assert.doesNotMatch(JSON.stringify([...call.headers]), /private-session-token|OLD-Key/);
    assert.equal(call.headers.get('Content-Type'), call.options.method === 'POST' ? 'application/json' : null);
  }
});

test('JZ Google invalid inputs and missing destructive confirmation never send a request', async () => {
  let requests = 0;
  await withFetch(async () => { requests++; throw new Error('Unexpected request'); }, async () => {
    for (const key of ['', 'inside whitespace', 'x'.repeat(201)]) {
      await apiError(() => jzGoogleApi.verify(key), { code: 'INVALID_INPUT', uncertain: false });
      await apiError(() => jzGoogleApi.redeem({ cardKey: key, accountSession: accountId }), { code: 'INVALID_INPUT', uncertain: false });
    }
    for (const keys of [[], ['bad key'], Array.from({ length: 101 }, (_, i) => `key-${i}`)]) {
      await apiError(() => jzGoogleApi.query(keys), { code: 'INVALID_INPUT' });
      await apiError(() => jzGoogleApi.batchStatus(keys), { code: 'INVALID_INPUT' });
    }
    await apiError(() => jzGoogleApi.redeem({ cardKey: 'key', accountSession: JSON.stringify({ user: { id: accountId } }) }), { code: 'INVALID_INPUT' });
    await apiError(() => jzGoogleApi.redeem({ cardKey: 'key', accountSession: accountId, confirmOverride: 'true' as unknown as boolean }), { code: 'INVALID_INPUT' });
    for (const confirmed of [false, undefined, 'true']) {
      await apiError(() => jzGoogleApi.recycle('key', confirmed as true), { code: 'CONFIRMATION_REQUIRED', uncertain: false });
      await apiError(() => jzGoogleApi.cancelQueue('key', confirmed as true), { code: 'CONFIRMATION_REQUIRED', uncertain: false });
    }
  });
  assert.equal(requests, 0);
});

test('JZ Google forwards explicit override only as a boolean with the original account target', async () => {
  const bodies: unknown[] = [];
  await withFetch(async (_path, options) => { bodies.push(JSON.parse(String(options?.body))); return reply(redeemed); }, async () => {
    await jzGoogleApi.redeem({ cardKey: 'override', accountSession: accountId, confirmOverride: false });
    await jzGoogleApi.redeem({ cardKey: 'override', accountSession: session, confirmOverride: true });
  });
  assert.deepEqual(bodies, [{ cardKey: 'override', accountSession: accountId, confirmOverride: false }, { cardKey: 'override', accountSession: session, confirmOverride: true }]);
});

test('JZ Google requires numeric code zero, an envelope message, and explicit redemption success', async () => {
  for (const payload of [null, [], {}, { code: 0, data: redeemed }, { code: 0, message: null, data: redeemed }, { code: null, message: 'success', data: redeemed }]) {
    await withFetch(async () => envelope(payload), async () => {
      await apiError(() => jzGoogleApi.redeem({ cardKey: 'strict-envelope', accountSession: accountId }), { code: 'INVALID_RESPONSE', uncertain: true });
    });
  }
  await withFetch(async () => envelope({ code: '0', message: 'success', data: redeemed }), async () => {
    await apiError(() => jzGoogleApi.redeem({ cardKey: 'string-zero', accountSession: accountId }), { code: '0' });
  });
  for (const data of [{}, { success: false }, { success: 'true' }, { success: 1 }, { success: true, recordId: -1 }, { success: true, recordId: 1.5 }, { success: true, expiresDate: 42 }]) {
    await withFetch(async () => reply(data), async () => {
      await apiError(() => jzGoogleApi.redeem({ cardKey: 'strict-success', accountSession: accountId }), { code: 'INVALID_RESPONSE', uncertain: true });
    });
  }
});

test('JZ Google rejects malformed inventory, verification, and recovery data instead of inventing defaults', async () => {
  const cases: { run: () => unknown; values: unknown[] }[] = [
    { run: () => jzGoogleApi.inventory(), values: [{ ...inventory, plusAvailable: undefined }, { ...inventory, maintenance: undefined }, { ...inventory, available: -1 }, { ...inventory, queued: 0.5 }, { ...inventory, todayConsumed: Number.MAX_SAFE_INTEGER + 1 }, { ...inventory, maintenance: 'false' }] },
    { run: () => jzGoogleApi.verify('key'), values: [{ ...verification, valid: 'true' }, { ...verification, status: '0' }, { ...verification, statusDesc: null }, { ...verification, uncertain: 'false' }, { ...verification, operation: { ...operation, phase: 'future' } }] },
    { run: () => jzGoogleApi.operationStatus('key'), values: [{ uncertain: false }, { operation: null }, { operation: { ...operation, kind: 'other' }, uncertain: true }, { operation: { ...operation, accountId: 5 }, uncertain: true }] },
    { run: () => jzGoogleApi.recycleResult('key'), values: [{}, { newCardKey: '' }, { newCardKey: 'contains space' }] },
  ];
  for (const { run, values } of cases) for (const data of values) {
    await withFetch(async () => reply(data), async () => { await apiError(run, { code: 'INVALID_RESPONSE', uncertain: false }); });
  }
  await withFetch(async () => reply({ ...verification, valid: false, status: -1 }), async () => { assert.equal((await jzGoogleApi.verify('absent')).valid, false); });
  await withFetch(async () => reply({ operation: null, uncertain: false }), async () => { assert.deepEqual(await jzGoogleApi.operationStatus('key'), { operation: null, uncertain: false }); });
});

test('JZ Google inventory accepts mandatory availability and maintenance without ancillary counts', async () => {
  for (const data of [{ plusAvailable: 4, maintenance: false }, { ...inventory, queued: undefined }]) {
    await withFetch(async () => reply(data), async () => {
      assert.deepEqual(await jzGoogleApi.inventory(), JSON.parse(JSON.stringify(data)));
    });
  }
});

test('JZ Google destructive results require a new key or explicit cancellation success', async () => {
  for (const data of [{}, { newCardKey: '' }, { newCardKey: 'old-key' }, { newCardKey: 'has spaces' }]) {
    await withFetch(async () => reply(data), async () => { await apiError(() => jzGoogleApi.recycle('OLD-Key', true), { code: 'INVALID_RESPONSE', uncertain: true }); });
  }
  for (const data of [{}, { cancelled: false }, { cancelled: 'true' }]) {
    await withFetch(async () => reply(data), async () => { await apiError(() => jzGoogleApi.cancelQueue('OLD-Key', true), { code: 'INVALID_RESPONSE', uncertain: true }); });
  }
});

test('JZ Google bulk results accept reordered case-normalized identities and retain unknown states', async () => {
  const details = [{ key: 'SECOND', state: 'future-state' }, { key: 'OLD-KEY', state: 'used', channel: 'local', plan_type: 'oai.chatgpt.plus' }];
  const statuses = [{ ...batch, cardKey: 'SECOND', status: 99, statusDesc: 'future-status' }, { ...batch, cardKey: 'OLD-KEY' }];
  await withFetch(async path => reply(String(path).endsWith('/cards/query') ? details : statuses), async () => {
    assert.deepEqual(await jzGoogleApi.query(['OLD-Key', 'second']), details);
    assert.deepEqual(await jzGoogleApi.batchStatus(['OLD-Key', 'second']), statuses);
  });
});

test('JZ Google bulk results reject missing, duplicate, unrelated, and malformed card identities', async () => {
  for (const data of [[], [card], [card, card], [card, { ...card, key: 'unrequested' }], [card, { ...card, key: 'second', account_id: 7 }]]) {
    await withFetch(async () => reply(data), async () => { await apiError(() => jzGoogleApi.query(['OLD-Key', 'second']), { code: 'INVALID_RESPONSE', uncertain: false }); });
  }
  for (const data of [[], [batch], [batch, batch], [batch, { ...batch, cardKey: 'unrequested' }], [batch, { ...batch, cardKey: 'second', usedTime: 7 }]]) {
    await withFetch(async () => reply(data), async () => { await apiError(() => jzGoogleApi.batchStatus(['OLD-Key', 'second']), { code: 'INVALID_RESPONSE', uncertain: false }); });
  }
});

test('JZ Google transport, non-JSON, and 5xx mutation failures stay uncertain and never retry automatically', async () => {
  const mutations = [() => jzGoogleApi.redeem({ cardKey: 'ambiguous', accountSession: accountId }), () => jzGoogleApi.recycle('ambiguous', true), () => jzGoogleApi.cancelQueue('ambiguous', true)];
  const failures: { response: () => Promise<Response>; code: string; status: number }[] = [
    { response: async () => { throw new Error('private connection details'); }, code: 'NETWORK_ERROR', status: 0 },
    { response: async () => new Response('<html>private gateway error</html>', { status: 502 }), code: 'INVALID_RESPONSE', status: 502 },
    { response: async () => envelope({ code: 'UPSTREAM_UNAVAILABLE', message: 'private provider text' }, 503), code: 'UPSTREAM_UNAVAILABLE', status: 503 },
  ];
  for (const run of mutations) for (const failure of failures) {
    let requests = 0;
    await withFetch(async () => { requests++; return failure.response(); }, async () => {
      await apiError(run, { code: failure.code, status: failure.status, uncertain: true }, error => assert.doesNotMatch(error.message, /private/));
    });
    assert.equal(requests, 1);
  }
  for (const failure of failures) await withFetch(async () => failure.response(), async () => {
    await apiError(() => jzGoogleApi.operationStatus('ambiguous'), { code: failure.code, uncertain: false });
  });
});

test('JZ Google business ambiguity and server uncertainty are retained while clear local refusals remain certain', async () => {
  for (const code of [60801, 60805, 60806, 50000, 'MUTATION_UNCERTAIN', 'OPERATION_UNCERTAIN', 'MUTATION_PENDING']) {
    await withFetch(async () => envelope({ code, message: 'supplier text' }), async () => { await apiError(() => jzGoogleApi.redeem({ cardKey: 'business-ambiguous', accountSession: accountId }), { code, uncertain: true }); });
  }
  for (const code of ['NOT_CONFIGURED', 'STORE_UNAVAILABLE', 'STORE_FULL']) {
    await withFetch(async () => envelope({ code, message: 'local refusal' }, 503), async () => { await apiError(() => jzGoogleApi.redeem({ cardKey: 'local-refusal', accountSession: accountId }), { code, uncertain: false }); });
  }
  await withFetch(async () => envelope({ code: 60802, message: 'no inventory' }), async () => { await apiError(() => jzGoogleApi.redeem({ cardKey: 'no-inventory', accountSession: accountId }), { code: 60802, uncertain: false }); });
  await withFetch(async () => envelope({ code: 'OPERATION_UNCERTAIN', message: 'server state', uncertain: true }, 409), async () => { await apiError(() => jzGoogleApi.operationStatus('key'), { uncertain: true }); });
});

test('JZ Google 60804 retains safe confirmation data and excludes credentials and upstream messages', async () => {
  const privateText = 'private-session-token';
  const data = { success: false, requireConfirm: true, currentPlan: 'plus', queued: true, queuePosition: 3, productId: 'oai.chatgpt.plus', accountSession: session, accessToken: privateText, email: 'private@example.invalid', accountId, newCardKey: 'private-key' };
  await withFetch(async () => envelope({ code: 60804, message: privateText, data }, 200, { 'X-Trace-Id': 'jz-safe.trace:123' }), async () => {
    await apiError(() => jzGoogleApi.redeem({ cardKey: 'confirmation', accountSession: session }), { code: 60804, uncertain: false, traceId: 'jz-safe.trace:123' }, error => {
      assert.deepEqual(error.data, { success: false, requireConfirm: true, currentPlan: 'plus', queued: true, queuePosition: 3, productId: 'oai.chatgpt.plus' });
      assert.doesNotMatch(`${error.message}\n${JSON.stringify(error)}`, /private-session-token|private@example|private-key|accountSession|accessToken/);
    });
  });
  const unsafe = new JzGoogleApiError(400, { code: 60804, message: privateText, data: { success: false, requireConfirm: true, currentPlan: '<script>private</script>', queuePosition: -1, productId: 'bad product' } }, false, null, 'Bearer private-token');
  assert.deepEqual(unsafe.data, { success: false, requireConfirm: true });
  assert.equal(unsafe.traceId, null);
  for (const data of [undefined, {}, { success: true, requireConfirm: true }, { success: false, requireConfirm: false }, { success: 'false', requireConfirm: true }]) {
    await withFetch(async () => envelope({ code: 60804, message: 'confirmation?', data }), async () => { await apiError(() => jzGoogleApi.redeem({ cardKey: 'unclear-confirmation', accountSession: accountId }), { code: 60804, uncertain: true }); });
  }
});

test('JZ Google Retry-After accepts seconds and dates, caps delays, and uses the 429 fallback', async () => {
  const now = Date.parse('2026-10-21T00:00:00Z');
  assert.equal(jzGoogleRetrySeconds('7'), 7);
  assert.equal(jzGoogleRetrySeconds('0.1'), 1);
  assert.equal(jzGoogleRetrySeconds(' 3 '), 3);
  assert.equal(jzGoogleRetrySeconds('Wed, 21 Oct 2026 00:00:10 GMT', now), 10);
  assert.equal(jzGoogleRetrySeconds('Wed, 21 Oct 2026 00:00:00 GMT', now + 10_000), 0);
  assert.equal(jzGoogleRetrySeconds('999999999'), 86_400);
  assert.equal(jzGoogleRetrySeconds('9'.repeat(400)), null);
  for (const value of [null, '', ' ', 'invalid', 'Infinity']) assert.equal(jzGoogleRetrySeconds(value), null);
  for (const [header, retryAfter] of [[undefined, 60], ['invalid', 60], ['7', 7]] as const) {
    await withFetch(async () => envelope({ code: 42900, message: 'slow down' }, 429, header ? { 'Retry-After': header } : {}), async () => {
      await apiError(() => jzGoogleApi.verify('key'), { code: 42900, status: 429, retryAfter, uncertain: false });
    });
  }
  const date = new Date(Date.now() + 120_000).toUTCString();
  await withFetch(async () => envelope({ code: 40000, message: 'slow down' }, 429, { 'Retry-After': date }), async () => {
    await apiError(() => jzGoogleApi.verify('key'), { status: 429 }, error => { assert.ok(error.retryAfter !== null && error.retryAfter >= 119 && error.retryAfter <= 120); assert.match(error.message, /Слишком много/); });
  });
});

test('JZ Google guards all mutations for the same case-normalized card while allowing recovery and other cards', async () => {
  let finish!: (response: Response) => void;
  let writes = 0;
  await withFetch((path, options) => {
    const url = String(path);
    if (url.endsWith('/verify-cardkey')) return Promise.resolve(reply(verification));
    if (url.endsWith('/operations/status')) return Promise.resolve(reply({ operation, uncertain: true }));
    if (url.endsWith('/cardkey/recycle-result')) return Promise.resolve(reply({ newCardKey: 'new-key' }));
    writes++;
    const body = JSON.parse(String(options?.body));
    if (writes === 1) return new Promise(resolve => { finish = resolve; });
    return Promise.resolve(reply(body.cardKey === 'other-card' ? { cancelled: true } : redeemed));
  }, async () => {
    const first = jzGoogleApi.redeem({ cardKey: ' MiXeD-key ', accountSession: accountId });
    try {
      await apiError(() => jzGoogleApi.redeem({ cardKey: 'mixed-KEY', accountSession: session }), { code: 'OPERATION_PENDING', uncertain: false });
      await apiError(() => jzGoogleApi.recycle('MIXED-KEY', true), { code: 'OPERATION_PENDING' });
      await apiError(() => jzGoogleApi.cancelQueue('mixed-key', true), { code: 'OPERATION_PENDING' });
      await jzGoogleApi.verify('mixed-key');
      await jzGoogleApi.operationStatus('mixed-key');
      await jzGoogleApi.recycleResult('mixed-key');
      await jzGoogleApi.cancelQueue('other-card', true);
      assert.equal(writes, 2);
      finish(reply(redeemed));
      await first;
      await jzGoogleApi.redeem({ cardKey: 'mixed-key', accountSession: accountId });
      assert.equal(writes, 3);
    } finally { finish(reply(redeemed)); await first; }
  });
});

test('JZ Google explicit read cancellation stays an AbortError', async () => {
  const controller = new AbortController();
  let requestSignal: AbortSignal | null | undefined;
  await withFetch((_path, options) => {
    requestSignal = options?.signal;
    return new Promise((_resolve, reject) => { options?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true }); });
  }, async () => {
    const read = jzGoogleApi.operationStatus('read-cancel', controller.signal);
    controller.abort();
    await assert.rejects(read, failure => failure instanceof DOMException && failure.name === 'AbortError');
    assert.equal(requestSignal?.aborted, true);
  });
});

test('JZ Google every mutation waits through 35 seconds and times out at 160 seconds', async t => {
  const mutations = [() => jzGoogleApi.redeem({ cardKey: 'long-redeem', accountSession: accountId }),
    () => jzGoogleApi.recycle('long-recycle', true), () => jzGoogleApi.cancelQueue('long-cancel', true)];
  for (const [index, run] of mutations.entries()) await t.test(String(index), async child => {
    child.mock.timers.enable({ apis: ['setTimeout'] });
    let requestSignal: AbortSignal | null | undefined;
    await withFetch((_path, options) => {
      requestSignal = options?.signal;
      return new Promise((_resolve, reject) => options?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true }));
    }, async () => {
      const failure = apiError(run, { code: 'UPSTREAM_TIMEOUT', uncertain: true });
      child.mock.timers.tick(35_001);
      assert.equal(requestSignal?.aborted, false);
      child.mock.timers.tick(124_998);
      assert.equal(requestSignal?.aborted, false);
      child.mock.timers.tick(1);
      await failure;
      assert.equal(requestSignal?.aborted, true);
    });
  });
});

test('JZ Google treats every HTTP 429 as a certain rate limit without automatically retrying', async () => {
  const mutations = [() => jzGoogleApi.redeem({ cardKey: 'limited-redeem', accountSession: accountId }),
    () => jzGoogleApi.recycle('limited-recycle', true), () => jzGoogleApi.cancelQueue('limited-cancel', true)];
  for (const run of mutations) for (const validJson of [false, true]) {
    let calls = 0;
    await withFetch(async () => {
      calls++;
      return validJson ? envelope({ code: 42900, message: 'supplier text', uncertain: true }, 429, { 'Retry-After': '3', 'X-Trace-Id': 'safe.trace:123' })
        : new Response('<html>unavailable</html>', { status: 429, headers: { 'X-Trace-Id': 'safe.trace:123' } });
    }, async () => {
      await apiError(run, { code: validJson ? 42900 : 429, status: 429, uncertain: false, retryAfter: validJson ? 3 : 60, traceId: 'safe.trace:123' });
    });
    assert.equal(calls, 1);
  }
});

test('JZ Google uses only screened providerMessage and strips submitted credentials from messages and traces', async () => {
  const diagnostic = 'Регион аккаунта не поддерживается.';
  await withFetch(async () => envelope({ code: 40000, message: 'private raw text', providerMessage: diagnostic }), async () => {
    await apiError(() => jzGoogleApi.redeem({ cardKey: 'diagnostic-card', accountSession: session }), { code: 40000, uncertain: false }, error => {
      assert.equal(error.providerMessage, diagnostic);
      assert.ok(error.message.endsWith(diagnostic));
      assert.doesNotMatch(error.message, /private raw text/);
    });
  });
  const privateSession = JSON.stringify({ account: { id: accountId }, credentials: { value: 'sensitive-value' }, authentication: 'another-private-value' });
  for (const providerMessage of [privateSession, 'Ошибка: sensitive-value.', 'Ошибка: another-private-value.', 'Bearer private-value', 'accessToken=value', '<script>private</script>']) {
    await withFetch(async () => envelope({ code: 40000, message: providerMessage, providerMessage }, 200, { 'X-Trace-Id': 'sensitive-value' }), async () => {
      await apiError(() => jzGoogleApi.redeem({ cardKey: 'diagnostic-card', accountSession: privateSession }), { code: 40000, traceId: null }, error => {
        assert.equal(error.providerMessage, undefined);
        assert.doesNotMatch(JSON.stringify(error), /sensitive-value|another-private-value|accessToken/);
      });
    });
  }
  for (const traceId of ['diagnostic-card', 'private-session-token']) {
    await withFetch(async () => new Response('<html>unavailable</html>', { status: 502, headers: { 'X-Trace-Id': traceId } }), async () => {
      await apiError(() => jzGoogleApi.redeem({ cardKey: 'diagnostic-card', accountSession: session }), { code: 'INVALID_RESPONSE', traceId: null, uncertain: true });
    });
  }
});
