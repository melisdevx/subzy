export type OperationKind = 'create' | 'disable' | 'repair';
export interface OperationState {
  readonly pending: boolean;
  readonly uncertain: boolean;
  readonly succeeded: boolean;
}
export type OperationBlock = 'pending' | 'uncertain' | 'succeeded';

const idle: OperationState = Object.freeze({ pending: false, uncertain: false, succeeded: false });
const states = new Map<string, OperationState>();
const listeners = new Set<() => void>();

function operationId(kind: OperationKind, key: string) {
  const normalized = kind === 'repair' ? key.trim() : key.trim().toUpperCase();
  return `${kind}:${normalized}`;
}

function publish(id: string, state: OperationState) {
  states.set(id, Object.freeze(state));
  for (const listener of listeners) listener();
}

// Snapshots retain their identity until a state transition, as useSyncExternalStore requires.
export function getOperationState(kind: OperationKind, key: string): OperationState {
  return states.get(operationId(kind, key)) ?? idle;
}

export function subscribeOperations(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

// Atomic reservation happens before a network request and survives component unmounts.
export function beginOperation(kind: OperationKind, key: string): OperationBlock | null {
  const state = getOperationState(kind, key);
  if (state.pending) return 'pending';
  if (state.uncertain) return 'uncertain';
  if (state.succeeded) return 'succeeded';
  publish(operationId(kind, key), { pending: true, uncertain: false, succeeded: false });
  return null;
}

export function endOperation(kind: OperationKind, key: string, outcome: 'succeeded' | 'uncertain' | 'failed'): void {
  publish(operationId(kind, key), {
    pending: false,
    uncertain: outcome === 'uncertain',
    succeeded: outcome === 'succeeded',
  });
}

// Call only after a fresh state check, or explicit confirmation of absent Claude credit.
// A state check cannot cancel the reservation held by an unfinished request.
export function resetOperation(kind: OperationKind, key: string, expected?: OperationState): boolean {
  const id = operationId(kind, key);
  const state = states.get(id);
  // A read started before a write cannot reconcile the write's eventual outcome.
  if (expected && getOperationState(kind, key) !== expected) return false;
  if (state?.pending) return false;
  if (state) {
    states.delete(id);
    for (const listener of listeners) listener();
  }
  return true;
}
