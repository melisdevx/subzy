import assert from 'node:assert/strict';
import test from 'node:test';
import { beginOperation, endOperation, getOperationState, resetOperation, subscribeOperations } from './operations';

test('a pending operation cannot be repeated or cleared by a concurrent state check', () => {
  const key = ' 550e8400-e29b-41d4-a716-446655440000 ';
  assert.equal(beginOperation('create', key), null);
  const pending = getOperationState('create', key);
  assert.equal(pending, getOperationState('create', key.trim().toUpperCase()));
  assert.equal(beginOperation('create', key), 'pending');
  assert.equal(resetOperation('create', key), false);
  assert.equal(getOperationState('create', key), pending);
  endOperation('create', key, 'uncertain');
  assert.equal(beginOperation('create', key), 'uncertain');
  assert.equal(resetOperation('create', key), true);
  assert.deepEqual(getOperationState('create', key), { pending: false, uncertain: false, succeeded: false });
});

test('repair outcome locks survive remounts and require explicit confirmation before reset', () => {
  const taskId = 'repair-test-task';
  assert.equal(beginOperation('repair', taskId), null);
  endOperation('repair', taskId, 'uncertain');
  assert.equal(beginOperation('repair', taskId), 'uncertain');
  resetOperation('repair', taskId);
  assert.equal(beginOperation('repair', taskId), null);
  endOperation('repair', taskId, 'succeeded');
  assert.equal(beginOperation('repair', taskId), 'succeeded');
  assert.equal(getOperationState('repair', taskId).succeeded, true);
  resetOperation('repair', taskId);
});

test('store snapshots are stable and subscriptions report only real transitions', () => {
  const key = 'subscription-test-key';
  const initial = getOperationState('disable', key);
  assert.equal(initial, getOperationState('disable', key));
  let notifications = 0;
  const unsubscribe = subscribeOperations(() => { notifications += 1; });
  assert.equal(beginOperation('disable', key), null);
  assert.notEqual(getOperationState('disable', key), initial);
  assert.equal(beginOperation('disable', key), 'pending');
  assert.equal(resetOperation('disable', key), false);
  assert.equal(notifications, 1);
  endOperation('disable', key, 'failed');
  assert.equal(notifications, 2);
  unsubscribe();
  resetOperation('disable', key);
  assert.equal(notifications, 2);
});

test('successful state-changing operations require reconciliation before repetition', () => {
  for (const kind of ['create', 'disable'] as const) {
    const key = `successful-${kind}`;
    assert.equal(beginOperation(kind, key), null);
    endOperation(kind, key, 'succeeded');
    assert.equal(beginOperation(kind, key), 'succeeded');
    resetOperation(kind, key);
    assert.equal(beginOperation(kind, key), null);
    endOperation(kind, key, 'failed');
    resetOperation(kind, key);
  }
});

test('a stale read cannot clear the outcome of a newer operation', () => {
  const key = 'stale-read-lock';
  const before = getOperationState('create', key);
  beginOperation('create', key);
  endOperation('create', key, 'uncertain');
  assert.equal(resetOperation('create', key, before), false);
  assert.equal(beginOperation('create', key), 'uncertain');
  const fresh = getOperationState('create', key);
  assert.equal(resetOperation('create', key, fresh), true);
});
