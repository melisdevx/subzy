import { useEffect, useState, useSyncExternalStore } from 'react';
import { api, ApiError } from './api';
import type { Task } from './types';
import { saveLastTask } from './storage';

interface TaskSnapshot {
  task: Task | null;
  taskId: string | null;
  pollingError: string;
  pollingPaused: boolean;
  refreshing: boolean;
  restoring: boolean;
}

interface TrackerOptions {
  query?: (id: string, signal?: AbortSignal) => Promise<Task>;
  save?: (id: string) => void;
  now?: () => number;
  schedule?: (callback: () => void, delay: number) => ReturnType<typeof setTimeout>;
  cancelSchedule?: (timer: ReturnType<typeof setTimeout>) => void;
}

interface TaskRequest {
  id: string;
  generation: number;
  controller: AbortController;
  promise: Promise<void>;
}

const emptySnapshot = (): TaskSnapshot => ({ task: null, taskId: null, pollingError: '', pollingPaused: false, refreshing: false, restoring: false });

// The tracker contains only task metadata. It never reads a saved task automatically.
// Query scheduling is independent of page components, so switching tabs preserves recovery.
export function createTaskTracker(options: TrackerOptions = {}) {
  const query = options.query ?? api.queryTask;
  const save = options.save ?? saveLastTask;
  const now = options.now ?? Date.now;
  const schedule = options.schedule ?? setTimeout;
  const cancelSchedule = options.cancelSchedule ?? clearTimeout;
  const listeners = new Set<() => void>();
  let snapshot = emptySnapshot();
  let currentRequest: TaskRequest | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let generation = 0;
  let lastQuery = Number.NEGATIVE_INFINITY;
  let active = true;
  let notFound = false;

  function publish(next: TaskSnapshot) {
    snapshot = next;
    for (const listener of listeners) listener();
  }

  function clearTimer() {
    if (timer !== null) cancelSchedule(timer);
    timer = null;
  }

  function cancelRequest() {
    generation += 1;
    currentRequest?.controller.abort();
    currentRequest = null;
    clearTimer();
  }

  function shouldPoll() {
    return active && snapshot.taskId !== null && !notFound
      && snapshot.task?.status !== 'completed' && snapshot.task?.status !== 'failed';
  }

  function schedulePoll() {
    clearTimer();
    if (!shouldPoll() || currentRequest) return;
    timer = schedule(() => {
      timer = null;
      void startQuery(false);
    }, 4000);
  }

  function isCurrent(request: TaskRequest) {
    return active && currentRequest === request && request.generation === generation
      && snapshot.taskId === request.id && !request.controller.signal.aborted;
  }

  async function performQuery(request: TaskRequest) {
    try {
      const next = await query(request.id, request.controller.signal);
      if (!isCurrent(request)) return;
      if (next.id !== request.id) throw new ApiError('INVALID_RESPONSE');
      notFound = false;
      publish({ ...snapshot, task: next, pollingError: '', pollingPaused: false });
    } catch (error) {
      if (!isCurrent(request)) return;
      notFound = error instanceof ApiError && String(error.code) === '11601';
      publish({ ...snapshot, pollingPaused: notFound, pollingError: error instanceof Error ? error.message : 'Не удалось обновить статус активации.' });
    } finally {
      // A cancelled request may settle after the next task has already started.
      if (isCurrent(request)) {
        currentRequest = null;
        publish({ ...snapshot, refreshing: false, restoring: false });
        schedulePoll();
      }
    }
  }

  function startQuery(force: boolean, manual = false): Promise<void> {
    if (!active || !snapshot.taskId) return Promise.resolve();
    if (currentRequest?.id === snapshot.taskId) return currentRequest.promise;
    if (!force && now() - lastQuery < 3000) {
      schedulePoll();
      return Promise.resolve();
    }
    if (manual) notFound = false;
    clearTimer();
    const request: TaskRequest = {
      id: snapshot.taskId,
      generation,
      controller: new AbortController(),
      promise: Promise.resolve(),
    };
    currentRequest = request;
    lastQuery = now();
    publish({ ...snapshot, refreshing: true, restoring: snapshot.task === null, pollingPaused: false });
    request.promise = performQuery(request);
    return request.promise;
  }

  const refresh = () => startQuery(false, true);

  const restoreTask = (rawId: string): Promise<void> => {
    const id = rawId.trim();
    if (!id || id.length > 64) {
      if (active) publish({ ...snapshot, pollingError: 'Идентификатор задачи должен содержать от 1 до 64 символов.' });
      return Promise.resolve();
    }
    // Persist before any asynchronous query, even if the originating form unmounted.
    save(id);
    if (!active) return Promise.resolve();
    if (snapshot.taskId === id) return currentRequest?.promise ?? Promise.resolve();
    cancelRequest();
    notFound = false;
    lastQuery = Number.NEGATIVE_INFINITY;
    publish({ ...emptySnapshot(), taskId: id });
    return startQuery(true);
  };

  const acceptTask = (next: Task) => {
    save(next.id);
    if (!active) return;
    cancelRequest();
    notFound = false;
    lastQuery = now();
    publish({ ...emptySnapshot(), taskId: next.id, task: next });
    schedulePoll();
  };

  const resetTask = () => {
    cancelRequest();
    notFound = false;
    lastQuery = Number.NEGATIVE_INFINITY;
    if (active) publish(emptySnapshot());
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    restoreTask,
    acceptTask,
    resetTask,
    refresh,
    start: () => { active = true; schedulePoll(); },
    dispose: () => {
      active = false;
      cancelRequest();
      // Clear transient flags for React StrictMode's setup/cleanup/setup lifecycle.
      snapshot = { ...snapshot, refreshing: false, restoring: false };
    },
  };
}

export function useTask() {
  const [tracker] = useState(() => createTaskTracker());
  const snapshot = useSyncExternalStore(tracker.subscribe, tracker.getSnapshot, tracker.getSnapshot);
  useEffect(() => { tracker.start(); return () => tracker.dispose(); }, [tracker]);
  return {
    ...snapshot,
    acceptTask: tracker.acceptTask,
    resetTask: tracker.resetTask,
    restoreTask: tracker.restoreTask,
    refresh: tracker.refresh,
  };
}
