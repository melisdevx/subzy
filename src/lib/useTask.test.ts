import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError } from './api';
import { createTaskTracker } from './useTask';
import type { Task } from './types';

function task(id: string, status: Task['status'] = 'processing'): Task {
  return { id, status, plan: 'Pro', status_text: null, queue_position: null };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function fakeClock() {
  let time = 10_000;
  let sequence = 0;
  const pending = new Map<number, { callback: () => void; due: number }>();
  const schedule = (callback: () => void, delay: number) => {
    const id = ++sequence;
    pending.set(id, { callback, due: time + delay });
    return id as unknown as ReturnType<typeof setTimeout>;
  };
  return {
    now: () => time,
    schedule,
    cancelSchedule: (timer: ReturnType<typeof setTimeout>) => { pending.delete(timer as unknown as number); },
    pendingCount: () => pending.size,
    advance: (milliseconds: number) => {
      time += milliseconds;
      for (const [id, timer] of [...pending]) {
        if (timer.due <= time) { pending.delete(id); timer.callback(); }
      }
    },
  };
}

test('restore persists an authoritative ID immediately and deduplicates an unfinished query', async () => {
  const clock = fakeClock();
  const response = deferred<Task>();
  const saved: string[] = [];
  const calls: string[] = [];
  const tracker = createTaskTracker({ ...clock, save: id => saved.push(id), query: id => { calls.push(id); return response.promise; } });
  const first = tracker.restoreTask('known-task');
  assert.deepEqual(saved, ['known-task']);
  assert.equal(tracker.getSnapshot().taskId, 'known-task');
  assert.equal(tracker.getSnapshot().task, null);
  assert.equal(tracker.getSnapshot().restoring, true);
  const second = tracker.restoreTask('known-task');
  assert.equal(first, second);
  assert.deepEqual(calls, ['known-task']);
  response.resolve(task('known-task', 'completed'));
  await first;
  assert.equal(tracker.getSnapshot().restoring, false);
  assert.equal(clock.pendingCount(), 0);
  clock.advance(4000);
  await tracker.restoreTask('known-task');
  assert.deepEqual(calls, ['known-task']);
  tracker.dispose();
});

test('switching ID starts immediately and stale error/finally cannot overwrite the new request', async () => {
  const clock = fakeClock();
  const oldResponse = deferred<Task>();
  const newResponse = deferred<Task>();
  const signals: AbortSignal[] = [];
  const calls: string[] = [];
  const tracker = createTaskTracker({ ...clock, save: () => {}, query: (id, signal) => {
    calls.push(id); signals.push(signal!); return id === 'old' ? oldResponse.promise : newResponse.promise;
  } });
  const oldRequest = tracker.restoreTask('old');
  const newRequest = tracker.restoreTask('new');
  assert.deepEqual(calls, ['old', 'new']);
  assert.equal(signals[0]!.aborted, true);
  oldResponse.reject(new Error('stale error'));
  await oldRequest;
  assert.equal(tracker.getSnapshot().taskId, 'new');
  assert.equal(tracker.getSnapshot().pollingError, '');
  assert.equal(tracker.getSnapshot().restoring, true);
  assert.equal(tracker.getSnapshot().refreshing, true);
  newResponse.resolve(task('new', 'completed'));
  await newRequest;
  assert.equal(tracker.getSnapshot().task?.id, 'new');
  assert.equal(clock.pendingCount(), 0);
  tracker.dispose();
});

test('a transient restoration failure polls the retained ID after four seconds and terminal states stop polling', async () => {
  const clock = fakeClock();
  let calls = 0;
  const terminal = deferred<Task>();
  const tracker = createTaskTracker({ ...clock, save: () => {}, query: async () => {
    calls += 1;
    if (calls === 1) throw new Error('temporary network error');
    return terminal.promise;
  } });
  await tracker.restoreTask('recovery-id');
  assert.equal(tracker.getSnapshot().taskId, 'recovery-id');
  assert.equal(tracker.getSnapshot().pollingError, 'temporary network error');
  clock.advance(3999);
  assert.equal(calls, 1);
  clock.advance(1);
  assert.equal(calls, 2);
  const request = tracker.refresh();
  assert.equal(calls, 2);
  terminal.resolve(task('recovery-id', 'failed'));
  await request;
  assert.equal(tracker.getSnapshot().pollingError, '');
  assert.equal(clock.pendingCount(), 0);
  clock.advance(40_000);
  assert.equal(calls, 2);
  tracker.dispose();
});

for (const code of [11601, '11601'] as const) test(`not-found (${typeof code} code) preserves the ID, pauses polling, and permits a throttled manual retry`, async () => {
  const clock = fakeClock();
  let calls = 0;
  const tracker = createTaskTracker({ ...clock, save: () => {}, query: async id => {
    calls += 1;
    if (calls === 1) throw new ApiError(code);
    return task(id, 'completed');
  } });
  await tracker.restoreTask('not-yet-found');
  assert.equal(tracker.getSnapshot().taskId, 'not-yet-found');
  assert.match(tracker.getSnapshot().pollingError, /не найдена/);
  assert.equal(tracker.getSnapshot().pollingPaused, true);
  assert.equal(clock.pendingCount(), 0);
  await tracker.refresh();
  assert.equal(calls, 1);
  clock.advance(3000);
  await tracker.refresh();
  assert.equal(calls, 2);
  assert.equal(tracker.getSnapshot().task?.status, 'completed');
  assert.equal(tracker.getSnapshot().pollingError, '');
  assert.equal(tracker.getSnapshot().pollingPaused, false);
  tracker.dispose();
});

test('reset and unmount cancel requests and prevent delayed results from changing task state', async () => {
  const clock = fakeClock();
  const responses = [deferred<Task>(), deferred<Task>()];
  const signals: AbortSignal[] = [];
  let calls = 0;
  const tracker = createTaskTracker({ ...clock, save: () => {}, query: (_id, signal) => { signals.push(signal!); return responses[calls++]!.promise; } });
  const resetRequest = tracker.restoreTask('reset-task');
  tracker.resetTask();
  assert.equal(signals[0]!.aborted, true);
  responses[0]!.resolve(task('reset-task'));
  await resetRequest;
  assert.equal(tracker.getSnapshot().taskId, null);
  assert.equal(tracker.getSnapshot().task, null);
  const unmountRequest = tracker.restoreTask('unmounted-task');
  tracker.dispose();
  assert.equal(signals[1]!.aborted, true);
  responses[1]!.reject(new Error('late failure'));
  await unmountRequest;
  assert.equal(tracker.getSnapshot().pollingError, '');
  assert.equal(tracker.getSnapshot().refreshing, false);
  assert.equal(clock.pendingCount(), 0);
});

test('a status response for a different task cannot report false completion', async () => {
  const clock = fakeClock();
  const tracker = createTaskTracker({ ...clock, save: () => {}, query: async () => task('another-task', 'completed') });
  await tracker.restoreTask('requested-task');
  assert.equal(tracker.getSnapshot().taskId, 'requested-task');
  assert.equal(tracker.getSnapshot().task, null);
  assert.match(tracker.getSnapshot().pollingError, /ответ/);
  assert.equal(clock.pendingCount(), 1);
  tracker.dispose();
});
