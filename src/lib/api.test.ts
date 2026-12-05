import assert from 'node:assert/strict';
import test from 'node:test';
import { api, ApiError } from './api';
import { getOperationState, resetOperation } from './operations';

const card = { status_text: 'ready', available: true, plan: 'Pro', task_id: null };
const task = { id: 'created-task', status: 'queued', status_text: null, plan: 'Pro', queue_position: 1 };
const reply = (data: unknown, code: number | string = 0, status = 200) => new Response(JSON.stringify({ code, msg: 'response', data }), { status });

test('unknown Rainbow error codes preserve the supplier message', () => {
  for (const code of ['__proto__', 'constructor', 'toString']) assert.equal(new ApiError(code, 'supplier text').message, 'supplier text');
});

for (const endpoint of ['check', 'resolve', 'batch'] as const) test(`${endpoint} response started before a mutation cannot release its uncertain reservation`, async () => {
  const original = globalThis.fetch;
  const key = `stale-${endpoint}`;
  let resolveRead!: (response: Response) => void;
  let calls = 0;
  globalThis.fetch = path => {
    if (String(path).endsWith('/create')) { calls += 1; return Promise.reject(new Error('connection lost')); }
    return new Promise(resolve => { resolveRead = resolve; });
  };
  try {
    const read = endpoint === 'check' ? api.checkCard(key) : endpoint === 'resolve' ? api.resolveCard(key) : api.batchQuery([key]);
    await assert.rejects(api.createTask('claude', key, 'inspection'), cause => cause instanceof ApiError && cause.uncertain);
    const record = { card_key: key, status: 0, available: true };
    resolveRead(reply(endpoint === 'check' ? card : endpoint === 'resolve' ? { provider: 'rainbow', vendor: 'claude', card } : [record]));
    await read;
    assert.equal(getOperationState('create', key).uncertain, true);
    await assert.rejects(api.createTask('claude', key, 'inspection'), cause => cause instanceof ApiError && cause.code === 'OPERATION_UNCERTAIN');
    assert.equal(calls, 1);
    globalThis.fetch = async () => reply(card);
    await api.checkCard(key);
    assert.equal(getOperationState('create', key).uncertain, false);
  } finally { globalThis.fetch = original; resetOperation('create', key); }
});

test('accepted task creation cannot repeat until a fresh check proves the key reusable', async () => {
  const original = globalThis.fetch;
  const key = 'accepted-create';
  let sent = 0;
  globalThis.fetch = async path => {
    if (String(path).endsWith('/create')) { sent += 1; return reply(task); }
    return reply({ ...card, available: false, task_id: task.id });
  };
  try {
    await api.createTask('claude', key, 'inspection');
    await assert.rejects(api.createTask('claude', key, 'inspection'), cause => cause instanceof ApiError && cause.code === 'OPERATION_COMPLETED');
    await api.checkCard(key);
    await assert.rejects(api.createTask('claude', key, 'inspection'), cause => cause instanceof ApiError && cause.code === 'OPERATION_COMPLETED');
    assert.equal(sent, 1);
  } finally { globalThis.fetch = original; resetOperation('create', key); }
});

for (const result of [{ code: 11508, status: 200 }, { code: 90008, status: 500 }]) {
  test(`task refusal ${result.code}/${result.status} requires recovery before repetition`, async () => {
    const original = globalThis.fetch;
    const key = `refusal-${result.code}`;
    globalThis.fetch = async () => reply(null, result.code, result.status);
    try {
      await assert.rejects(api.createTask('claude', key, 'inspection'), cause => cause instanceof ApiError && cause.code === result.code);
      await assert.rejects(api.createTask('claude', key, 'inspection'), cause => cause instanceof ApiError && cause.code === 'OPERATION_UNCERTAIN');
    } finally { globalThis.fetch = original; resetOperation('create', key); }
  });
}
