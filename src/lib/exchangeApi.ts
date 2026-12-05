import type { ExchangeAnnouncement, ExchangeBatchItem, ExchangeBatchResult, ExchangeCancellation, ExchangeCreateResult, ExchangeErrorPayload, ExchangeHealth, ExchangeQueueStatus, ExchangeSubscriptionResult, ExchangeTask, ExchangeVerification } from './exchangeTypes';
import { lookupMessage } from './messages';

export const EXCHANGE_API_PATH = '/api/providers/exchange';

const localMessages: Record<string, string> = {
  NOT_CONFIGURED: 'Поставщик ещё не подключён. Обратитесь к оператору сайта.',
  UPSTREAM_TIMEOUT: 'Поставщик не ответил вовремя. Проверьте состояние операции.',
  UPSTREAM_UNAVAILABLE: 'Не удалось связаться с поставщиком. Проверьте состояние операции позже.',
  UPSTREAM_INVALID_RESPONSE: 'Получен неполный ответ поставщика. Проверьте состояние операции.',
  NETWORK_ERROR: 'Не удалось связаться с сайтом. Проверьте подключение к интернету.',
  INVALID_RESPONSE: 'Не удалось прочитать ответ сервиса. Проверьте состояние операции.',
  OPERATION_PENDING: 'Предыдущий запрос ещё выполняется. Дождитесь результата.',
  OPERATION_UNCERTAIN: 'Предыдущий запрос мог быть принят. Сначала проверьте состояние ключа и задачи.',
};

export class ExchangeApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly uncertain: boolean;
  readonly retryAfter: number | null;
  readonly payload: ExchangeErrorPayload;
  readonly details: ExchangeErrorPayload;
  readonly data: ExchangeErrorPayload;
  readonly task_id?: string;
  readonly taskId?: string;
  readonly task_status?: string;

  constructor(status: number, payload: ExchangeErrorPayload, uncertain = false, retryAfter: number | null = null) {
    super(payload.error || lookupMessage(localMessages, payload.code) || 'Не удалось выполнить запрос. Попробуйте позже.');
    this.name = 'ExchangeApiError';
    this.status = status; this.code = payload.code;
    this.uncertain = uncertain || payload.uncertain === true;
    this.retryAfter = retryAfter;
    this.payload = payload; this.details = payload; this.data = payload;
    this.task_id = payload.task_id; this.taskId = payload.task_id; this.task_status = payload.status;
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function retrySeconds(value: string | null, payload: Record<string, unknown>): number | null {
  const seconds = value !== null && value.trim() !== '' ? Number(value) : payload.retry_after;
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds) : null;
}

interface RequestOptions {
  body?: object;
  signal?: AbortSignal;
  mutation?: boolean;
  headers?: Record<string, string>;
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.mutation ? 70_000 : 35_000);
  const abort = () => controller.abort();
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) controller.abort();
  try {
    const response = await fetch(`${EXCHANGE_API_PATH}${path}`, {
      method: options.body === undefined ? 'GET' : 'POST',
      headers: { ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }), ...options.headers },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      signal: controller.signal, cache: 'no-store', credentials: 'same-origin',
    });
    let payload: unknown;
    try { payload = await response.json(); }
    catch { throw new ExchangeApiError(response.status, { code: 'INVALID_RESPONSE' }, options.mutation); }
    if (!record(payload)) throw new ExchangeApiError(response.status, { code: 'INVALID_RESPONSE' }, options.mutation);
    if (!response.ok) {
      // recharge_closed is an explicit refusal before consuming the key; preserve its original message.
      const uncertain = payload.uncertain === true || (options.mutation === true && response.status >= 500
        && payload.code !== 'recharge_closed' && payload.code !== 'NOT_CONFIGURED');
      throw new ExchangeApiError(response.status, payload as ExchangeErrorPayload, uncertain, retrySeconds(response.headers.get('Retry-After'), payload));
    }
    const replayed = response.headers.get('Idempotent-Replay') === 'true';
    return { ...payload, ...(replayed ? { replayed: true } : {}) } as T;
  } catch (cause) {
    if (cause instanceof ExchangeApiError || options.signal?.aborted) throw cause;
    throw new ExchangeApiError(0, { code: controller.signal.aborted ? 'UPSTREAM_TIMEOUT' : 'NETWORK_ERROR' }, options.mutation);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', abort);
  }
}

const pending = new Set<string>();
const uncertain = new Set<string>();
const operationKey = (kind: string, cdk: string) => `${kind}:${cdk.trim().toUpperCase()}`;

async function mutate<T>(kind: string, identity: string, run: () => Promise<T>, guardUncertain = true): Promise<T> {
  const key = operationKey(kind, identity);
  if (pending.has(key)) throw new ExchangeApiError(0, { code: 'OPERATION_PENDING' });
  if (guardUncertain && uncertain.has(key)) throw new ExchangeApiError(0, { code: 'OPERATION_UNCERTAIN' }, true);
  pending.add(key);
  try { return await run(); }
  catch (cause) {
    if (guardUncertain && (!(cause instanceof ExchangeApiError) || cause.uncertain)) uncertain.add(key);
    throw cause;
  } finally { pending.delete(key); }
}

export const exchangeApi = {
  health: (signal?: AbortSignal) => request<ExchangeHealth>('/', { signal }),
  announcement: (signal?: AbortSignal) => request<ExchangeAnnouncement>('/announcement', { signal }),
  queueStatus: (signal?: AbortSignal) => request<ExchangeQueueStatus>('/recharge/queue-status', { signal }),
  queueEventsUrl: `${EXCHANGE_API_PATH}/recharge/queue-events`,
  verify: (cdk: string, signal?: AbortSignal) => request<ExchangeVerification>('/recharge/verify-cdk', { body: { cdk_code: cdk }, signal }),
  lookupTask: (cdk: string, signal?: AbortSignal) => request<ExchangeTask>(`/lookup/task?${new URLSearchParams({ cdk_code: cdk })}`, { signal }),
  lookupTasks: (codes: string[], method: 'GET' | 'POST' = 'POST', signal?: AbortSignal) => method === 'GET'
    ? request<{ tasks: ExchangeTask[] }>(`/lookup/tasks?${new URLSearchParams({ codes: codes.join(',') })}`, { signal })
    : request<{ tasks: ExchangeTask[] }>('/lookup/tasks', { body: { codes }, signal }),
  createTask: (cdk: string, session: string) => mutate('create', cdk, () => request<ExchangeCreateResult>('/recharge/create-task', { body: { cdk_code: cdk, session_json: session }, mutation: true })),
  cancelTask: (cdk: string) => mutate('cancel', cdk, () => request<ExchangeCancellation>('/recharge/cancel-task', { body: { cdk_code: cdk }, mutation: true })),
  checkSubscription: (session: string, signal?: AbortSignal) => request<ExchangeSubscriptionResult>('/recharge/check-subscription', { body: { token_input: session }, signal }),
  challengeResolved: (cdk: string, taskId: string) => mutate('challenge', `${cdk}:${taskId}`, () => request<{ status: string }>('/recharge/challenge-resolved', { body: { cdk_code: cdk, task_id: taskId }, mutation: true }), false),
  createBatch: (items: ExchangeBatchItem[], idempotencyKey: string) => mutate('batch', idempotencyKey, () => request<ExchangeBatchResult>('/partner/tasks/batch', { body: { items }, headers: { 'Idempotency-Key': idempotencyKey }, mutation: true }), false),
  // Caller must reconcile BOTH fresh verify and lookup results before lifting uncertainty.
  confirmState: (cdk: string) => {
    for (const kind of ['create', 'cancel']) {
      const key = operationKey(kind, cdk);
      if (!pending.has(key)) uncertain.delete(key);
    }
  },
};
