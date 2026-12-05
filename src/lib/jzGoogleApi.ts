import type { JzGoogleBatchStatus, JzGoogleCancelQueueResult, JzGoogleCardDetail, JzGoogleErrorData, JzGoogleErrorPayload, JzGoogleInventory, JzGoogleOperation, JzGoogleOperationStatus, JzGoogleRedeemInput, JzGoogleRedeemResult, JzGoogleRecycleResult, JzGoogleVerification } from './jzGoogleTypes';
import { jzGoogleRequestSecrets, parseJzGoogleAccount, safeJzGoogleProviderMessage } from './jzGoogleTypes';
export { parseJzGoogleAccount, parseJzGoogleKeys, jzGoogleProductName, jzGoogleStatusLabel, jzGoogleStateLabel, jzGoogleUsedTime } from './jzGoogleTypes';

export const JZ_GOOGLE_API_PATH = '/api/providers/jzgoogle';

const messages: Record<string, string> = {
  NOT_CONFIGURED: 'Поставщик пока не подключён. Обратитесь к оператору сайта.',
  NETWORK_ERROR: 'Нет связи с сайтом. Проверьте подключение и состояние операции.',
  UPSTREAM_TIMEOUT: 'Время ожидания истекло. Сначала проверьте состояние операции.',
  UPSTREAM_UNAVAILABLE: 'Поставщик временно недоступен. Проверьте состояние позже.',
  UPSTREAM_INVALID_RESPONSE: 'Поставщик вернул неполный ответ. Проверьте состояние операции.',
  INVALID_RESPONSE: 'Не удалось подтвердить ответ сервиса. Проверьте состояние операции.',
  INVALID_INPUT: 'Проверьте ключ и данные аккаунта.',
  CONFIRMATION_REQUIRED: 'Для этой операции необходимо явное подтверждение.',
  OPERATION_PENDING: 'Для этого ключа уже выполняется операция. Дождитесь результата.',
  MUTATION_PENDING: 'Для этого ключа уже выполняется операция. Дождитесь результата.',
  MUTATION_UNCERTAIN: 'Результат предыдущей операции не подтверждён. Проверьте состояние и обратитесь в поддержку.',
  OPERATION_UNCERTAIN: 'Результат предыдущей операции не подтверждён. Проверьте состояние и обратитесь в поддержку.',
  STORE_UNAVAILABLE: 'Не удалось сохранить состояние операции. Обратитесь к оператору сайта.',
  STORE_FULL: 'Хранилище операций заполнено. Обратитесь к оператору сайта.',
  RECYCLE_RESULT_NOT_FOUND: 'Сохранённый результат замены ключа не найден. Обратитесь в поддержку.',
  UPSTREAM_IDENTITY_MISMATCH: 'Ответ относится к другому ключу. Обратитесь в поддержку для проверки.',
  ACCOUNT_MISMATCH: 'Аккаунт отличается от исходной операции. Восстановите её состояние.',
  OVERRIDE_NOT_CONFIRMED: 'Сначала подтвердите предупреждение о существующей подписке.',
  '40000': 'Операция недоступна. Проверьте состояние ключа и наличие технических работ.',
  '40001': 'Проверьте формат ключа и данных аккаунта.',
  '60601': 'Ключ не найден. Проверьте, что скопировали его целиком.',
  '60602': 'Ключ использован или заблокирован. Проверьте его состояние.',
  '60701': 'Для ключа не найдены данные активации. Обратитесь в поддержку.',
  '60801': 'Для ключа уже выполняется операция. Проверьте его состояние.',
  '60802': 'Нет свободных ресурсов для активации. Дождитесь пополнения.',
  '60803': 'Не удалось подтвердить данные аккаунта. Проверьте Account ID или Session JSON.',
  '60804': 'На аккаунте уже есть подписка. Для продолжения нужно отдельное подтверждение замены.',
  '60805': 'Поставщик сообщил об ошибке активации. Сначала проверьте ключ и аккаунт.',
  '60806': 'Ключ находится в исторической очереди. Проверьте его состояние.',
  '50000': 'Поставщик не подтвердил результат. Сначала проверьте состояние операции.',
  '429': 'Слишком много запросов. Дождитесь окончания паузы.',
  '42900': 'Слишком много запросов. Дождитесь окончания паузы.',
};

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
const finiteInteger = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value);
const nonnegative = (value: unknown): value is number => finiteInteger(value) && value >= 0;
const optionalText = (value: unknown) => value === undefined || typeof value === 'string';
const nullableText = (value: unknown) => value === undefined || value === null || typeof value === 'string';
const codeValue = (value: unknown): value is number | string => finiteInteger(value) || (typeof value === 'string' && /^[A-Za-z0-9_]{1,80}$/.test(value));

function safeErrorData(value: unknown): JzGoogleErrorData | undefined {
  if (!record(value)) return undefined;
  const data: JzGoogleErrorData = {};
  if (typeof value.success === 'boolean') data.success = value.success;
  if (typeof value.requireConfirm === 'boolean') data.requireConfirm = value.requireConfirm;
  if (typeof value.currentPlan === 'string' && /^[a-zA-Z0-9_. -]{1,80}$/.test(value.currentPlan)) data.currentPlan = value.currentPlan;
  if (typeof value.queued === 'boolean') data.queued = value.queued;
  if (nonnegative(value.queuePosition)) data.queuePosition = value.queuePosition;
  if (typeof value.productId === 'string' && /^[a-zA-Z0-9_.-]{1,80}$/.test(value.productId)) data.productId = value.productId;
  return Object.keys(data).length ? data : undefined;
}

function safeTraceId(value: string | null, secrets: readonly string[] = []): string | null {
  return value && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value)
    && !secrets.some(secret => value.toLowerCase().includes(secret.toLowerCase())) ? value : null;
}

export class JzGoogleApiError extends Error {
  readonly status: number;
  readonly code: number | string;
  readonly uncertain: boolean;
  readonly retryAfter: number | null;
  readonly traceId: string | null;
  readonly providerMessage: string | undefined;
  readonly data: JzGoogleErrorData | undefined;

  constructor(status: number, payload: JzGoogleErrorPayload = {}, uncertain = false, retryAfter: number | null = null, traceId: string | null = null) {
    const code = codeValue(payload.code) ? payload.code : 'UNKNOWN_ERROR';
    const key = status === 429 ? '429' : String(code);
    const message = Object.hasOwn(messages, key) ? messages[key] : 'Не удалось выполнить запрос. Проверьте состояние операции и обратитесь в поддержку.';
    const providerMessage = safeJzGoogleProviderMessage(payload.providerMessage);
    super(providerMessage ? `${message} ${providerMessage}` : message);
    this.name = 'JzGoogleApiError';
    this.status = status;
    this.code = code;
    this.uncertain = status !== 429 && (uncertain || payload.uncertain === true);
    this.retryAfter = status === 429 ? retryAfter ?? 60 : retryAfter;
    this.traceId = safeTraceId(traceId);
    this.providerMessage = providerMessage;
    this.data = safeErrorData(payload.data);
  }
}

export function jzGoogleRetrySeconds(value: string | null, now = Date.now()): number | null {
  if (!value?.trim()) return null;
  if (/^\d+(?:\.\d+)?$/.test(value.trim())) {
    const seconds = Number(value);
    return Number.isFinite(seconds) ? Math.min(86_400, Math.ceil(seconds)) : null;
  }
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.min(86_400, Math.max(0, Math.ceil((date - now) / 1000))) : null;
}

function operation(value: unknown): value is JzGoogleOperation {
  return record(value) && ['redeem', 'recycle', 'cancel-queue'].includes(String(value.kind))
    && ['pending', 'uncertain', 'confirmation_required', 'succeeded', 'rejected'].includes(String(value.phase))
    && typeof value.updatedAt === 'string' && optionalText(value.accountId);
}

function verification(value: unknown): value is JzGoogleVerification {
  return record(value) && typeof value.valid === 'boolean' && finiteInteger(value.status) && typeof value.statusDesc === 'string'
    && optionalText(value.productId) && optionalText(value.message)
    && (value.operation === undefined || value.operation === null || operation(value.operation))
    && (value.uncertain === undefined || typeof value.uncertain === 'boolean');
}

function inventory(value: unknown): value is JzGoogleInventory {
  return record(value) && nonnegative(value.plusAvailable)
    && ['available', 'proliteAvailable', 'proAvailable', 'queued', 'plusQueued', 'proliteQueued', 'proQueued', 'todayConsumed'].every(field => value[field] === undefined || nonnegative(value[field]))
    && typeof value.maintenance === 'boolean';
}

function detail(value: unknown): value is JzGoogleCardDetail {
  return record(value) && typeof value.key === 'string' && !!value.key && typeof value.state === 'string' && !!value.state
    && optionalText(value.channel) && optionalText(value.plan_type) && nullableText(value.email) && nullableText(value.account_id) && nullableText(value.used_at);
}

function batchStatus(value: unknown): value is JzGoogleBatchStatus {
  return record(value) && typeof value.cardKey === 'string' && !!value.cardKey && typeof value.valid === 'boolean'
    && finiteInteger(value.status) && typeof value.statusDesc === 'string' && nullableText(value.usedTime) && nullableText(value.externalEmail);
}

function redeemed(value: unknown): value is JzGoogleRedeemResult {
  return record(value) && value.success === true && optionalText(value.message)
    && (value.recordId === undefined || nonnegative(value.recordId)) && nullableText(value.expiresDate);
}

function recycled(value: unknown): value is JzGoogleRecycleResult {
  return record(value) && typeof value.newCardKey === 'string' && validKey(value.newCardKey);
}

function validKey(value: string): boolean { return value.trim().length > 0 && value.trim().length <= 200 && !/\s/.test(value.trim()); }
function cardKey(value: string): string {
  if (!validKey(value)) throw new JzGoogleApiError(0, { code: 'INVALID_INPUT' });
  return value.trim();
}
function keysInput(values: string[]): string[] {
  const keys = [...new Set(values.map(cardKey))];
  if (!keys.length || keys.length > 100) throw new JzGoogleApiError(0, { code: 'INVALID_INPUT' });
  return keys;
}

function sameKeys<T>(values: T[], requested: string[], getKey: (value: T) => string): boolean {
  const expected = new Set(requested.map(key => key.toUpperCase()));
  const actual = values.map(value => getKey(value).toUpperCase());
  return actual.length === expected.size && new Set(actual).size === expected.size && actual.every(key => expected.has(key));
}

interface RequestOptions<T> {
  body?: object;
  signal?: AbortSignal;
  mutation?: boolean;
  validate: (value: unknown) => value is T;
}

async function request<T>(path: string, options: RequestOptions<T>): Promise<T> {
  const controller = new AbortController();
  // Every mutation includes server preflight followed by the supplier's 120-second request.
  const timer = setTimeout(() => controller.abort(), options.mutation ? 160_000 : 35_000);
  const abort = () => controller.abort();
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) controller.abort();
  try {
    const response = await fetch(`${JZ_GOOGLE_API_PATH}${path}`, {
      method: options.body === undefined ? 'GET' : 'POST',
      ...(options.body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(options.body) }),
      cache: 'no-store', credentials: 'same-origin', signal: controller.signal,
    });
    const retry = jzGoogleRetrySeconds(response.headers.get('Retry-After'));
    const trace = safeTraceId(response.headers.get('X-Trace-Id'), jzGoogleRequestSecrets(options.body));
    const invalid = () => new JzGoogleApiError(response.status, { code: response.status === 429 ? 429 : 'INVALID_RESPONSE' }, response.status === 429 ? false : options.mutation, retry, trace);
    let payload: unknown;
    try { payload = await response.json(); }
    catch { throw invalid(); }
    if (!record(payload) || !codeValue(payload.code) || typeof payload.message !== 'string') throw invalid();
    if (!response.ok || payload.code !== 0) {
      const code = String(payload.code);
      const localRefusal = ['NOT_CONFIGURED', 'STORE_UNAVAILABLE', 'STORE_FULL'].includes(code);
      const ambiguous = response.status !== 429 && !!options.mutation && !localRefusal && (response.status >= 500 || ['60801', '60805', '60806', '50000', 'MUTATION_UNCERTAIN', 'OPERATION_UNCERTAIN', 'MUTATION_PENDING'].includes(code)
        || (code === '60804' && (!record(payload.data) || payload.data.success !== false || payload.data.requireConfirm !== true)));
      throw new JzGoogleApiError(response.status, { code: payload.code, uncertain: response.status !== 429 && payload.uncertain === true,
        providerMessage: safeJzGoogleProviderMessage(payload.providerMessage, jzGoogleRequestSecrets(options.body)), data: safeErrorData(payload.data) }, ambiguous, retry, trace);
    }
    if (!options.validate(payload.data)) throw invalid();
    return payload.data;
  } catch (failure) {
    if (failure instanceof JzGoogleApiError) throw failure;
    if (options.signal?.aborted && !options.mutation) throw new DOMException('Request aborted', 'AbortError');
    throw new JzGoogleApiError(0, { code: controller.signal.aborted ? 'UPSTREAM_TIMEOUT' : 'NETWORK_ERROR' }, options.mutation);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', abort);
  }
}

const pending = new Set<string>();
async function mutate<T>(key: string, run: () => Promise<T>): Promise<T> {
  const identity = key.toUpperCase();
  if (pending.has(identity)) throw new JzGoogleApiError(0, { code: 'OPERATION_PENDING' });
  pending.add(identity);
  try { return await run(); }
  finally { pending.delete(identity); }
}

export const jzGoogleApi = {
  inventory: (signal?: AbortSignal) => request<JzGoogleInventory>('/inventory-status', { signal, validate: inventory }),
  verify: (key: string, signal?: AbortSignal) => request<JzGoogleVerification>('/verify-cardkey', { body: { cardKey: cardKey(key) }, signal, validate: verification }),
  query: (values: string[], signal?: AbortSignal) => {
    const keys = keysInput(values);
    return request<JzGoogleCardDetail[]>('/cards/query', { body: { keys }, signal,
      validate: (value): value is JzGoogleCardDetail[] => Array.isArray(value) && value.every(detail) && sameKeys(value, keys, item => item.key) });
  },
  batchStatus: (values: string[], signal?: AbortSignal) => {
    const cardKeys = keysInput(values);
    return request<JzGoogleBatchStatus[]>('/cardkey/batch-status', { body: { cardKeys }, signal,
      validate: (value): value is JzGoogleBatchStatus[] => Array.isArray(value) && value.every(batchStatus) && sameKeys(value, cardKeys, item => item.cardKey) });
  },
  redeem: (input: JzGoogleRedeemInput) => {
    const key = cardKey(input.cardKey);
    let accountSession: string;
    try { accountSession = parseJzGoogleAccount(input.accountSession).accountSession; }
    catch { return Promise.reject(new JzGoogleApiError(0, { code: 'INVALID_INPUT' })); }
    if (input.confirmOverride !== undefined && typeof input.confirmOverride !== 'boolean') return Promise.reject(new JzGoogleApiError(0, { code: 'INVALID_INPUT' }));
    return mutate(key, () => request<JzGoogleRedeemResult>('/redeem', {
      body: { cardKey: key, accountSession, ...(input.confirmOverride === undefined ? {} : { confirmOverride: input.confirmOverride }) },
      mutation: true, validate: redeemed,
    }));
  },
  recycle: (key: string, confirmed: true) => {
    const card = cardKey(key);
    if (confirmed !== true) return Promise.reject(new JzGoogleApiError(0, { code: 'CONFIRMATION_REQUIRED' }));
    return mutate(card, () => request<JzGoogleRecycleResult>('/cardkey/recycle', { body: { cardKey: card, confirmed: true }, mutation: true,
      validate: (value): value is JzGoogleRecycleResult => recycled(value) && value.newCardKey.toUpperCase() !== card.toUpperCase() }));
  },
  cancelQueue: (key: string, confirmed: true) => {
    const card = cardKey(key);
    if (confirmed !== true) return Promise.reject(new JzGoogleApiError(0, { code: 'CONFIRMATION_REQUIRED' }));
    return mutate(card, () => request<JzGoogleCancelQueueResult>('/cardkey/cancel-queue', { body: { cardKey: card, confirmed: true }, mutation: true,
      validate: (value): value is JzGoogleCancelQueueResult => record(value) && value.cancelled === true }));
  },
  operationStatus: (key: string, signal?: AbortSignal) => request<JzGoogleOperationStatus>('/operations/status', { body: { cardKey: cardKey(key) }, signal,
    validate: (value): value is JzGoogleOperationStatus => record(value) && (value.operation === null || operation(value.operation)) && typeof value.uncertain === 'boolean' }),
  recycleResult: (key: string, signal?: AbortSignal) => request<JzGoogleRecycleResult>('/cardkey/recycle-result', { body: { cardKey: cardKey(key) }, signal, validate: recycled }),
};
