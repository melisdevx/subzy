import type { Cloud0301BatchInput, Cloud0301BatchResult, Cloud0301Capacity, Cloud0301CreateInput, Cloud0301CreateResult, Cloud0301ErrorPayload, Cloud0301Order, Cloud0301OrderResult, Cloud0301Ping, Cloud0301Verification } from './cloud0301Types';
import { lookupMessage } from './messages';

export const CLOUD0301_API_PATH = '/api/providers/cloud0301';

const errorMessages: Record<string, string> = {
  NOT_CONFIGURED: 'Поставщик пока не подключён. Обратитесь к оператору сайта.',
  UPSTREAM_TIMEOUT: 'Поставщик не ответил вовремя. Сначала проверьте состояние заказа.',
  UPSTREAM_UNAVAILABLE: 'Не удалось связаться с поставщиком. Проверьте состояние позже.',
  UPSTREAM_INVALID_RESPONSE: 'Поставщик вернул неполный ответ. Проверьте состояние заказа.',
  INVALID_RESPONSE: 'Не удалось прочитать ответ. Проверьте состояние заказа.',
  NETWORK_ERROR: 'Нет связи с сайтом. Проверьте подключение к интернету.',
  OPERATION_PENDING: 'Предыдущий запрос ещё выполняется.',
  STORE_UNAVAILABLE: 'Хранилище заказов недоступно. Обратитесь к оператору сайта и проверьте исходный заказ перед повторной отправкой.',
  STORE_FULL: 'Хранилище заказов заполнено. Обратитесь к оператору сайта.',
  NEW_ATTEMPT_FORBIDDEN: 'Новая попытка пока недоступна. Обновите состояние заказа и дождитесь подтверждённого возврата ключа.',
  ORDER_STATE_UNKNOWN: 'Результат исходного заказа ещё не подтверждён. Обновите его состояние и не создавайте новый заказ.',
  SESSION_CHANGED_WHILE_UNCERTAIN: 'Войдите в исходный аккаунт и обновите статус заказа. Не создавайте новый заказ. Повтор исходного запроса требует прежней сессии.',
  ACCOUNT_ORDER_IN_PROGRESS: 'Для этого аккаунта уже есть незавершённый заказ. Дождитесь его результата.',
  PREVIOUS_ORDER_IN_PROGRESS: 'Предыдущая попытка снова проверяется поставщиком. Дождитесь её результата и не создавайте новый заказ.',
  UPSTREAM_IDENTITY_MISMATCH: 'Поставщик вернул другой заказ или ключ. Исходный результат требует проверки; обратитесь к оператору сайта.',
  TOO_MANY_ATTEMPTS: 'Для ключа слишком много попыток. Обратитесь к оператору сайта для проверки.',
  invalid_request: 'Проверьте введённые данные.',
  invalid_client_order_id: 'Неверный номер заказа сайта.',
  invalid_cdk_code: 'Вставьте полный ключ активации.',
  invalid_session: 'Вставьте JSON сессии с полем accessToken.',
  session_invalid: 'Поставщик не смог подтвердить сессию ChatGPT. Получите свежую сессию и попробуйте снова.',
  session_expired: 'Поставщик сообщил, что сессия ChatGPT истекла. Войдите заново и получите свежую сессию.',
  session_too_large: 'Сессия слишком велика. Получите данные заново.',
  payload_too_large: 'Запрос слишком большой. Получите сессию заново или уменьшите список заказов.',
  cdk_not_found: 'Ключ не найден. Проверьте, что скопировали его целиком.',
  cdk_used: 'Этот ключ уже использован. Восстановите заказ.',
  cdk_disabled: 'Ключ отключён. Обратитесь к продавцу.',
  cdk_expired: 'Срок действия ключа истёк.',
  cdk_unavailable: 'Ключ временно недоступен.',
  account_already_subscribed: 'На аккаунте уже есть подписка. Ключ не израсходован.',
  account_plan_incompatible: 'Подписка аккаунта несовместима с этим тарифом. Ключ не израсходован.',
  account_not_eligible: 'Этот тариф недоступен для аккаунта. Ключ не израсходован.',
  client_order_id_conflict: 'Номер заказа связан с другим ключом. Обратитесь в поддержку.',
  request_in_progress: 'Исходный запрос ещё выполняется. Проверьте его состояние.',
  conflict_retry: 'Состояние заказа меняется. Проверьте его позже.',
  plan_unavailable: 'Тариф временно недоступен. Ключ не израсходован.',
  order_not_found: 'Заказ не найден для этого ключа.',
  ORDER_NOT_OWNED: 'Этот номер заказа не связан с указанным ключом.',
  rate_limited: 'Слишком много запросов. Дождитесь окончания паузы.',
  too_many_auth_failures: 'Соединение с поставщиком временно ограничено. Обратитесь к оператору.',
  missing_auth: 'Ошибка подключения поставщика. Обратитесь к оператору.',
  invalid_timestamp: 'Ошибка времени сервера. Обратитесь к оператору.',
  invalid_nonce: 'Ошибка подключения поставщика. Обратитесь к оператору.',
  invalid_signature: 'Ошибка подключения поставщика. Обратитесь к оператору.',
  timestamp_expired: 'Нужно синхронизировать часы сервера. Обратитесь к оператору.',
  nonce_reused: 'Ошибка подключения поставщика. Повторите проверку позже.',
  key_disabled: 'Соединение с поставщиком отключено. Обратитесь к оператору.',
  ip_not_allowed: 'Поставщик отклонил адрес сервера. Обратитесь к оператору.',
  internal_error: 'Поставщик временно перегружен. Проверьте состояние позже.',
};

export class Cloud0301ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly uncertain: boolean;
  readonly retryAfter: number | null;
  readonly clientOrderId?: string;

  constructor(status: number, payload: Partial<Cloud0301ErrorPayload>, uncertain = false, retryAfter: number | null = null) {
    const sessionResultUnknown = (payload.code === 'session_invalid' || payload.code === 'session_expired')
      && (uncertain || payload.uncertain === true || status >= 500);
    super(sessionResultUnknown
      ? 'Поставщик не подтвердил результат проверки сессии. Сначала обновите состояние заказа и ключа; до проверки не отправляйте заказ повторно.'
      : lookupMessage(errorMessages, payload.code) ?? 'Не удалось выполнить запрос. Проверьте состояние позже.');
    this.name = 'Cloud0301ApiError';
    this.status = status;
    this.code = payload.code ?? 'UNKNOWN_ERROR';
    this.uncertain = uncertain || payload.uncertain === true;
    this.retryAfter = retryAfter;
    this.clientOrderId = payload.client_order_id;
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function cloud0301RetrySeconds(value: string | null, now = Date.now()): number | null {
  if (value === null || !value.trim()) return null;
  if (/^\d+(?:\.\d+)?$/.test(value.trim())) {
    const seconds = Number(value);
    return Number.isFinite(seconds) ? Math.min(86_400, Math.ceil(seconds)) : null;
  }
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.min(86_400, Math.max(0, Math.ceil((date - now) / 1000))) : null;
}

function order(value: unknown): value is Cloud0301Order {
  return record(value) && typeof value.order_id === 'string' && typeof value.client_order_id === 'string'
    && typeof value.plan === 'string' && ['processing', 'completed', 'returned', 'failed'].includes(String(value.status)) && typeof value.reason_code === 'string'
    && typeof value.message === 'string'
    && typeof value.cdk_returned === 'boolean' && typeof value.created_at === 'string' && typeof value.updated_at === 'string'
    && (value.finished_at === null || typeof value.finished_at === 'string') && Array.isArray(value.progress)
    && value.progress.every(step => record(step) && typeof step.step === 'string' && ['done', 'active', 'pending', 'ended'].includes(String(step.status))
      && (step.at === null || typeof step.at === 'string'));
}

const validators = {
  verify: (value: Record<string, unknown>) => typeof value.cdk_code === 'string' && typeof value.valid === 'boolean'
    && typeof value.plan === 'string' && ['active', 'used', 'disabled', 'expired', 'not_found'].includes(String(value.status))
    && typeof value.reason_code === 'string' && typeof value.expires_at === 'string' && typeof value.message === 'string'
    && (value.uncertain === undefined || typeof value.uncertain === 'boolean')
    && (value.client_order_id === undefined || typeof value.client_order_id === 'string')
    && (value.order === undefined || order(value.order)),
  capacity: (value: Record<string, unknown>) => typeof value.available === 'boolean' && typeof value.paused === 'boolean'
    && record(value.plans) && Object.values(value.plans).every(status => ['ok', 'low', 'out'].includes(String(status))),
  ping: (value: Record<string, unknown>) => typeof value.ok === 'boolean' && typeof value.server_time === 'string',
  create: (value: Record<string, unknown>) => order(value.order) && typeof value.duplicate === 'boolean',
  lookup: (value: Record<string, unknown>) => order(value.order),
  batch: (value: Record<string, unknown>) => Array.isArray(value.orders) && value.orders.every(order)
    && Array.isArray(value.not_found) && value.not_found.every(id => typeof id === 'string'),
};

async function request<T>(path: string, kind: keyof typeof validators, body?: object, signal?: AbortSignal, mutation = false, identity?: (value: Record<string, unknown>) => boolean): Promise<T> {
  const controller = new AbortController();
  // Server creation may spend 25s checking existing orders/CDK, then 60s on the signed POST.
  const timer = setTimeout(() => controller.abort(), mutation ? 95_000 : 35_000);
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) controller.abort();
  try {
    const response = await fetch(`${CLOUD0301_API_PATH}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      cache: 'no-store', credentials: 'same-origin', signal: controller.signal,
    });
    const retry = cloud0301RetrySeconds(response.headers.get('Retry-After'));
    let payload: unknown;
    try { payload = await response.json(); }
    catch { throw new Cloud0301ApiError(response.status, { code: 'INVALID_RESPONSE' }, mutation, retry); }
    if (!record(payload)) throw new Cloud0301ApiError(response.status, { code: 'INVALID_RESPONSE' }, mutation, retry);
    if (!response.ok) {
      const refused = payload.code === 'plan_unavailable' || payload.code === 'NOT_CONFIGURED';
      throw new Cloud0301ApiError(response.status, payload as Partial<Cloud0301ErrorPayload>, mutation && !refused
        && (response.status >= 500 || payload.code === 'request_in_progress' || payload.code === 'conflict_retry'), retry);
    }
    if (!validators[kind](payload) || (identity && !identity(payload))) throw new Cloud0301ApiError(response.status, { code: 'INVALID_RESPONSE' }, mutation, retry);
    return payload as T;
  } catch (failure) {
    if (failure instanceof Cloud0301ApiError || signal?.aborted) throw failure;
    throw new Cloud0301ApiError(0, { code: controller.signal.aborted ? 'UPSTREAM_TIMEOUT' : 'NETWORK_ERROR' }, mutation);
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
}

const pending = new Set<string>();

export const cloud0301Api = {
  verify: (cdk: string, signal?: AbortSignal) => request<Cloud0301Verification>('/cdk/verify', 'verify', { cdk_code: cdk }, signal, false,
    value => value.cdk_code === cdk.trim() && (!value.order || !value.client_order_id || (value.order as Cloud0301Order).client_order_id === value.client_order_id)),
  capacity: (signal?: AbortSignal) => request<Cloud0301Capacity>('/capacity', 'capacity', undefined, signal),
  ping: (signal?: AbortSignal) => request<Cloud0301Ping>('/ping', 'ping', undefined, signal),
  lookupOrder: (cdk: string, id: string, signal?: AbortSignal) => request<Cloud0301OrderResult>('/orders/lookup', 'lookup', { cdk_code: cdk, order_id: id }, signal, false,
    value => (value.order as Cloud0301Order).order_id === id),
  lookupClientOrder: (cdk: string, id: string, signal?: AbortSignal) => request<Cloud0301OrderResult>('/client-orders/lookup', 'lookup', { cdk_code: cdk, client_order_id: id }, signal, false,
    value => (value.order as Cloud0301Order).client_order_id === id),
  queryOrders: (input: Cloud0301BatchInput, signal?: AbortSignal) => request<Cloud0301BatchResult>('/orders/query', 'batch', input, signal, false,
    value => (value.orders as Cloud0301Order[]).every(item => input.order_ids?.includes(item.order_id) || input.client_order_ids?.includes(item.client_order_id))
      && (value.not_found as string[]).every(item => input.order_ids?.includes(item) || input.client_order_ids?.includes(item))),
  create: async (input: Cloud0301CreateInput): Promise<Cloud0301CreateResult> => {
    const key = input.cdk_code.trim();
    if (pending.has(key)) throw new Cloud0301ApiError(0, { code: 'OPERATION_PENDING' });
    pending.add(key);
    try { return await request<Cloud0301CreateResult>('/orders', 'create', input, undefined, true,
      value => !input.client_order_id || (value.order as Cloud0301Order).client_order_id === input.client_order_id); }
    finally { pending.delete(key); }
  },
};

export function cloud0301PlanName(plan: string): string {
  return lookupMessage({ plus: 'ChatGPT Plus', '5x': 'ChatGPT Pro 5x', '20x': 'ChatGPT Pro 20x', '25x': 'ChatGPT Pro 25x' }, plan)
    ?? (plan ? `Тариф ${plan}` : 'Тариф уточняется');
}

export function cloud0301StatusLabel(status: string): string {
  return lookupMessage({ processing: 'Выполняется', completed: 'Активирована', returned: 'Без списания', failed: 'Заказ закрыт' }, status) ?? 'Состояние уточняется';
}

export function cloud0301OrderMessage(value: Cloud0301Order): string {
  return lookupMessage({
    recharge_succeeded: 'Подписка активирована. Проверьте тариф в аккаунте ChatGPT.',
    session_invalid: 'Поставщик не смог подтвердить сессию ChatGPT. Получите свежую сессию.',
    account_already_subscribed: 'На аккаунте уже есть подписка.',
    account_billing_region_incompatible: 'Платёжный регион аккаунта не поддерживает тариф. Используйте другой аккаунт.',
    account_payment_restricted: 'Для аккаунта ограничена оплата. Рекомендуем другой аккаунт.',
    account_risk_control: 'Для аккаунта действуют ограничения безопасности. Попробуйте позже или используйте другой аккаунт.',
    payment_method_declined: 'Платёж отклонён. Списания не было.',
    payment_resources_unavailable: 'Платёжный канал временно недоступен.',
    verification_service_unavailable: 'Сервис проверки временно недоступен.',
    system_temporarily_unstable: 'Система временно работает нестабильно.',
    network_timeout: 'Произошёл временный сетевой сбой.',
    no_charge_cdk_returned: 'Активация не состоялась. Списания не было.',
    no_charge_unattributed: 'Списания не было. Причина сбоя уточняется.',
    payment_outcome_unknown: 'Идёт проверка результата оплаты. Не отправляйте новый заказ.',
    evidence_incomplete: 'Идёт дополнительная проверка. Не повторяйте заказ и не оформляйте подписку самостоятельно.',
    cdk_return_failed: 'Возврат ключа ещё не завершён. Дождитесь обновления результата.',
    task_closed: 'Заказ закрыт. Обратитесь в поддержку для проверки.',
  }, value.reason_code) ?? (value.status === 'processing' ? 'Заказ обрабатывается. Дождитесь результата и не оформляйте подписку повторно.'
    : value.status === 'completed' ? 'Подписка активирована.'
    : value.cdk_returned ? 'Активация не состоялась. Ключ возвращён.' : 'Заказ закрыт. Обратитесь в поддержку для проверки.');
}

export function cloud0301ProgressName(step: string): string | undefined {
  return lookupMessage({ submitted: 'Заказ принят', account_ready: 'Подготовка аккаунта', payment_submitted: 'Подтверждение платежа',
    payment_confirmed: 'Оплата подтверждена', renewal_cancelled: 'Автопродление отключено', done: 'Подписка активирована', returned: 'Ключ возвращён', closed: 'Заказ закрыт' }, step);
}

export function parseCloud0301List(value: string, maximum = 100): string[] {
  const items = [...new Set(value.split(/[\n,;]+/).map(item => item.trim()).filter(Boolean))];
  if (items.length > maximum) throw new Error(`Допустимо не более ${maximum} значений.`);
  return items;
}
