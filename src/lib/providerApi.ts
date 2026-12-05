import { ApiError } from './api';
import { lookupMessage } from './messages';
import type { RedeemActivationInput, RedeemActivationResult, RedeemCard, RedeemEnvelope, RedeemRefreshResult, RedeemServiceLevel, RedeemSubscriptionResult } from './providerTypes';

const messages: Record<string, string> = {
  'activation.ready': 'Ключ доступен для активации.',
  'activation.processing': 'Активация выполняется. Дождитесь результата проверки ключа.',
  'activation.completed': 'Подписка активирована. Войдите в аккаунт заново и проверьте тариф.',
  'activation.cooldown': 'Активация временно приостановлена. Дождитесь окончания паузы и проверьте ключ.',
  'activation.verify_failed': 'Зачисление выполнено, но подписку не удалось подтвердить. Войдите заново; если подписки нет, воспользуйтесь проверкой ниже.',
  'stock.out_of_stock': 'Тариф временно недоступен. Проверьте ключ позже или обратитесь к продавцу.',
  'provider.temporary_error': 'Сервис временно недоступен. Проверьте состояние ключа позже.',
  'provider.uncredited': 'Результат зачисления требует ручной проверки. Обратитесь к продавцу.',
  'cdk.not_found': 'Ключ не найден. Проверьте, что скопировали его полностью.',
  'cdk.voided': 'Ключ аннулирован.',
  'cdk.abnormal': 'Поставщик сообщил об ошибке ключа. Обратитесь к продавцу.',
  'cdk.after_sale_processed': 'По этому ключу уже выполнено послепродажное обслуживание.',
  'cdk.exchanged': 'Ключ заменён. Используйте новый ключ, выданный продавцом.',
  'input.invalid': 'Проверьте правильность заполнения полей.',
  'input.uid_required': 'Укажите полный идентификатор аккаунта.',
  'input.uid_invalid': 'Идентификатор аккаунта должен быть полным UUID.',
  'input.session_required': 'Вставьте полный сеанс аккаунта.',
  'account.session_invalid': 'Сеанс недействителен или истёк. Получите новое значение в своём аккаунте.',
  'account.workspace_not_supported': 'Для активации нужен личный аккаунт, а не рабочее пространство.',
  'account.plan_not_allowed': 'Текущий тариф аккаунта не подходит для этой активации.',
  'account.recent_activation_blocked': 'На этом аккаунте уже была успешная активация за последние 10 минут. Повторите позже.',
  'account.not_submittable': 'Аккаунт уже имеет подписку или недоступен для зачисления.',
  'account.too_new': 'Для Claude Max 5x/20x нужен аккаунт старше 30 суток. Ключ не использован.',
  'account.age_unverified': 'Не удалось подтвердить дату регистрации Claude. Ключ не использован.',
  'account.idv_required': 'В аккаунте Claude требуется подтверждение личности.',
  'account.billing_abnormal': 'В аккаунте Claude обнаружена проблема с оплатой.',
  'account.bind_error': 'Зачисление Claude требует ручной проверки. Обратитесь к продавцу.',
  'account.deactivated': 'Аккаунт отключён или ограничен.',
  'gift.not_found': 'Настройки тарифа не найдены. Обратитесь к продавцу.',
  'gift.inactive': 'Тариф отключён у поставщика.',
  'gift.unsupported_app': 'Этот продукт пока не поддерживается поставщиком.',
  'server.internal_error': 'Ошибка сервиса. Проверьте состояние ключа позже.',
  'rebind.success': 'Подписка восстановлена. Войдите в Claude заново и проверьте тариф.',
  'rebind.processing': 'Восстановление выполняется. Запросите результат после указанного времени ожидания.',
  'rebind.cooldown': 'Подождите перед следующим запросом восстановления.',
  'rebind.uid_mismatch': 'Session Key принадлежит другому аккаунту. Используйте сеанс исходного аккаунта.',
  'rebind.order_not_found': 'Для ключа не найдено завершённой активации.',
  'rebind.not_claude': 'Этот ключ предназначен для другого продукта.',
  'rebind.no_receipt': 'Для этого заказа недоступно самостоятельное восстановление. Обратитесь к продавцу.',
  'rebind.session_expired': 'Session Key истёк. Получите новый в аккаунте Claude.',
  'rebind.idv_required': 'В аккаунте Claude требуется подтверждение личности.',
  'rebind.billing_abnormal': 'В аккаунте Claude обнаружена проблема с оплатой.',
  'rebind.receipt_invalid': 'Квитанция заказа недействительна. Обратитесь к продавцу.',
  'rebind.account_error': 'Заказ требует ручной проверки аккаунта.',
  'rebind.no_entitlement': 'Подписка не обнаружена после восстановления. Обратитесь к продавцу.',
  'rebind.transaction_lose_oid': 'В квитанции нет идентификатора аккаунта. Обратитесь к продавцу.',
  'rebind.account_disabled': 'Аккаунт отключён или ограничен; восстановление недоступно.',
  'rebind.failed': 'Восстановление не выполнено. Обратитесь к продавцу.',
};

export function providerMessage(code?: string, message?: string): string {
  return lookupMessage(messages, code) || message || 'Не удалось выполнить запрос. Попробуйте позже.';
}

export class RedeemApiError extends ApiError {
  readonly requestId?: string;
  constructor(code: string, message?: string, uncertain = false, requestId?: string, retryAfter: number | null = null) {
    super(code, message, uncertain, retryAfter);
    this.requestId = requestId;
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function request<T>(endpoint: string, body: object, signal?: AbortSignal): Promise<RedeemEnvelope<T>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 70_000);
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) controller.abort();
  const mutation = endpoint === 'activate' || endpoint === 'claude_refresh';
  let requestId: string | undefined;
  let retryAfter: number | null = null;
  try {
    const response = await fetch(`/api/providers/redeemgpt/${endpoint}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      cache: 'no-store', credentials: 'same-origin', signal: controller.signal,
    });
    requestId = response.headers.get('X-Request-ID') || undefined;
    const retryHeader = response.headers.get('Retry-After');
    const retry = retryHeader !== null && retryHeader.trim() !== '' ? Number(retryHeader) : NaN;
    retryAfter = Number.isFinite(retry) && retry >= 0 ? Math.ceil(retry) : null;
    let payload: unknown;
    try { payload = await response.json(); }
    catch { throw new RedeemApiError('INVALID_RESPONSE', undefined, mutation, requestId, retryAfter); }
    if (!record(payload)) throw new RedeemApiError('INVALID_RESPONSE', undefined, mutation, requestId, retryAfter);
    if (!response.ok) throw new RedeemApiError(typeof payload.code === 'string' || typeof payload.code === 'number' ? String(payload.code) : 'UPSTREAM_UNAVAILABLE',
      typeof payload.msg === 'string' ? providerMessage(typeof payload.code === 'string' ? payload.code : undefined, payload.msg) : undefined,
      payload.uncertain === true || (mutation && response.status >= 500 && payload.code !== 'NOT_CONFIGURED'), requestId, retryAfter);
    if (typeof payload.success !== 'boolean' || typeof payload.msg !== 'string' || !Object.hasOwn(payload, 'data')
      || (payload.code !== undefined && typeof payload.code !== 'string')) {
      throw new RedeemApiError('INVALID_RESPONSE', undefined, mutation, requestId, retryAfter);
    }
    return { ...payload, ...(requestId ? { requestId } : {}) } as unknown as RedeemEnvelope<T>;
  } catch (error) {
    if (error instanceof ApiError || signal?.aborted) throw error;
    throw new RedeemApiError(controller.signal.aborted ? 'UPSTREAM_TIMEOUT' : 'NETWORK_ERROR', undefined, mutation, requestId);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

// Opaque CDKEY identity is case-sensitive and separate from the legacy operation registry.
const pending = new Set<string>();
const uncertain = new Set<string>();
const revisions = new Map<string, number>();

export function getRedeemOperationRevision(cdkey: string): number {
  return revisions.get(cdkey) ?? 0;
}

export function confirmRedeemCard(cdkey: string, expectedRevision?: number): void {
  if (!pending.has(cdkey) && (expectedRevision === undefined || expectedRevision === getRedeemOperationRevision(cdkey))) uncertain.delete(cdkey);
}

// Only documented refusals before fulfillment permit changing credentials without reconciliation.
const safeActivationRefusals = new Set([
  'input.invalid', 'input.uid_required', 'input.uid_invalid', 'input.session_required',
  'account.session_invalid', 'account.workspace_not_supported', 'account.plan_not_allowed',
  'account.recent_activation_blocked', 'account.not_submittable', 'account.too_new', 'account.age_unverified',
  'gift.not_found', 'gift.inactive', 'gift.unsupported_app', 'activation.cooldown', 'stock.out_of_stock',
  'cdk.not_found', 'cdk.voided', 'cdk.abnormal', 'cdk.after_sale_processed', 'cdk.exchanged',
]);

export function isUncertainRedeemActivation(result: RedeemEnvelope<RedeemActivationResult>): boolean {
  if (result.success) return true;
  const code = result.code || (record(result.data) && typeof result.data.status_code === 'string' ? result.data.status_code : undefined);
  return !code || !safeActivationRefusals.has(code);
}

export const redeemApi = {
  check: async (cdkey: string, signal?: AbortSignal) => {
    const before = getRedeemOperationRevision(cdkey);
    const result = await request<RedeemCard>('check', { cdkey }, signal);
    if (!result.success) throw new RedeemApiError(result.code ?? 'PROVIDER_ERROR', providerMessage(result.code, result.msg), false, result.requestId);
    if (!record(result.data) || typeof result.data.app !== 'string' || typeof result.data.gift_name !== 'string' || typeof result.data.use_status !== 'number') {
      throw new RedeemApiError('INVALID_RESPONSE', undefined, false, result.requestId);
    }
    confirmRedeemCard(cdkey, before);
    return result;
  },
  activate: async (cdkey: string, input: RedeemActivationInput) => {
    if (pending.has(cdkey)) throw new RedeemApiError('OPERATION_PENDING');
    if (uncertain.has(cdkey)) throw new RedeemApiError('OPERATION_UNCERTAIN', undefined, true);
    pending.add(cdkey);
    revisions.set(cdkey, getRedeemOperationRevision(cdkey) + 1);
    try {
      const result = await request<RedeemActivationResult>('activate', { cdkey, ...input });
      if (isUncertainRedeemActivation(result)) uncertain.add(cdkey);
      return result;
    } catch (error) {
      if (!(error instanceof ApiError) || error.uncertain) uncertain.add(cdkey);
      throw error;
    } finally {
      revisions.set(cdkey, getRedeemOperationRevision(cdkey) + 1);
      pending.delete(cdkey);
    }
  },
  serviceStatus: (product: string, signal?: AbortSignal) => request<{ product: string; level: RedeemServiceLevel }>('service_status', { product }, signal),
  refreshClaude: (cdkey: string, session: string) => request<RedeemRefreshResult>('claude_refresh', { cdkey, session_info: session }),
  refreshSubscription: (session: string) => request<RedeemSubscriptionResult>('refresh-subscription', { session_info: session }),
};
