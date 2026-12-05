import { lookupMessage } from './messages';
import type {
  AccountCredential,
  AccountInspection,
  CardCheckResult,
  CardRecord,
  InventoryItem,
  PublicConfig,
  RepairResult,
  Task,
  Vendor,
} from './types';
import { beginOperation, endOperation, getOperationState, resetOperation, type OperationKind } from './operations';
import type { ResolvedCard } from './providerTypes';

const errorMessages: Record<string, string> = {
  NOT_CONFIGURED: 'Сервис пока не подключён. Обратитесь к оператору сайта.',
  UPSTREAM_TIMEOUT: 'Сервис не ответил вовремя. Попробуйте проверить состояние операции.',
  UPSTREAM_UNAVAILABLE: 'Не удалось связаться с сервисом. Проверьте соединение и попробуйте позже.',
  UPSTREAM_INVALID_RESPONSE: 'Сервис вернул неполный ответ. Проверьте состояние операции.',
  NETWORK_ERROR: 'Не удалось связаться с сайтом. Проверьте подключение к интернету.',
  INVALID_RESPONSE: 'Не удалось прочитать ответ сервиса. Попробуйте проверить состояние операции.',
  OPERATION_PENDING: 'Предыдущий запрос ещё выполняется. Дождитесь его результата.',
  OPERATION_UNCERTAIN: 'Результат предыдущего запроса ещё не подтверждён. Сначала проверьте состояние операции.',
  OPERATION_COMPLETED: 'Эта операция уже выполнена. Проверьте её состояние перед новой попыткой.',
  AMBIGUOUS_PROVIDER: 'Ключ найден у нескольких поставщиков. Обратитесь к продавцу для уточнения канала активации.',
  PROVIDER_UNCONFIRMED: 'Не удалось определить поставщика ключа. Повторите проверку позже.',
  'cdk.not_found': 'Ключ не найден. Проверьте, что скопировали его целиком.',
  'cdk.voided': 'Ключ аннулирован. Обратитесь к продавцу.',
  'cdk.abnormal': 'Поставщик сообщил об ошибке ключа. Обратитесь к продавцу.',
  'gift.inactive': 'Тариф отключён у поставщика.',
  'gift.not_found': 'Настройки тарифа не найдены. Обратитесь к продавцу.',
  'provider.temporary_error': 'Сервис временно недоступен. Повторите проверку позже.',
  UPSTREAM_HTTP_ERROR: 'Сервис временно отклонил запрос. Проверьте состояние операции позже.',
  90001: 'Не удалось настроить проверку пользователя. Обратитесь к оператору сайта.',
  90002: 'Версия клиента устарела или имеет неверный формат. Обратитесь к оператору сайта.',
  90003: 'Сервис на техническом обслуживании. Попробуйте позже.',
  90004: 'Проверьте правильность заполнения полей.',
  90005: 'Сервис занят. Попробуйте позже.',
  90006: 'Запрошенная функция сервиса не найдена.',
  90007: 'Сервис не поддерживает этот способ запроса.',
  90008: 'Не удалось выполнить запрос. Попробуйте позже.',
  10001: 'Поставщик требует дополнительную проверку. Обратитесь к оператору сайта.',
  10002: 'Ключ активации недействителен. Проверьте, что скопировали его целиком.',
  10003: 'Эта платформа не поддерживается.',
  10004: 'Этот ключ предназначен для другой платформы.',
  10101: 'Поставщик требует дополнительную проверку. Обратитесь к оператору сайта.',
  10201: 'Эта платформа не поддерживается.',
  10701: 'Поставщик требует дополнительную проверку. Обратитесь к оператору сайта.',
  10601: 'Поставщик требует дополнительную проверку. Обратитесь к оператору сайта.',
  10602: 'Ключ активации недействителен.',
  10603: 'Ключ уже использован и не может быть отключён.',
  10604: 'Ключ уже отключён.',
  10605: 'Текущее состояние ключа не позволяет его отключить.',
  10606: 'Ключ используется или уже использован. Отключение невозможно.',
  10607: 'Сервис занят. Попробуйте позже.',
  10608: 'Сервис занят. Попробуйте позже.',
  11001: 'Не удалось получить данные аккаунта.',
  11002: 'Идентификатор аккаунта недействителен.',
  11003: 'Идентификатор текущего аккаунта не совпадает с указанным.',
  11004: 'Для активации нужен личный аккаунт.',
  11101: 'Токен доступа ChatGPT недействителен.',
  11102: 'Неверный формат токена доступа ChatGPT.',
  11201: 'Сеанс ChatGPT истёк. Войдите в аккаунт ещё раз.',
  11202: 'Не удалось проверить аккаунт ChatGPT.',
  11203: 'Проверка аккаунтов ChatGPT временно недоступна.',
  11301: 'Сеанс ChatGPT истёк. Войдите в аккаунт ещё раз.',
  11302: 'Не удалось проверить тариф ChatGPT.',
  11303: 'Проверка тарифов ChatGPT временно недоступна.',
  11501: 'Поставщик требует дополнительную проверку. Обратитесь к оператору сайта.',
  11502: 'Ключ активации недействителен.',
  11503: 'Этот ключ уже использован.',
  11504: 'Этот ключ отключён.',
  11505: 'Текущее состояние ключа не позволяет создать активацию.',
  11506: 'Эта платформа не поддерживается.',
  11507: 'Этот ключ предназначен для другой платформы.',
  11508: 'Для ключа уже существует активная задача. Восстановите её через проверку ключа.',
  11509: 'Проверка аккаунта истекла. Проверьте аккаунт ещё раз.',
  11510: 'Результат проверки аккаунта недействителен. Проверьте аккаунт ещё раз.',
  11511: 'Аккаунт не совпадает с аккаунтом, к которому привязан ключ.',
  11512: 'Сервис занят. Попробуйте позже.',
  11513: 'Сервис занят. Попробуйте позже.',
  11601: 'Задача активации не найдена. Повторите проверку позже или обратитесь в поддержку.',
  11401: 'Задача активации не найдена.',
  11402: 'Ручное зачисление доступно только для Claude.',
  11403: 'Платформа не соответствует ключу.',
  11404: 'Ключ не соответствует этой задаче активации.',
  11405: 'Задача ещё не завершена успешно.',
  11406: 'Ключ ещё не перешёл в состояние завершённой активации.',
  11407: 'В задаче отсутствует квитанция. Обратитесь к оператору сайта.',
  11408: 'Не удалось выполнить ручное зачисление. Проверьте подписку в аккаунте Claude.',
  11701: 'Не удалось отправить квитанцию. Проверьте подписку в аккаунте Claude.',
  11702: 'Сервис отправки квитанций временно недоступен. Проверьте подписку в аккаунте Claude.',
};

export class ApiError extends Error {
  readonly code: number | string;
  readonly uncertain: boolean;
  readonly retryAfter: number | null;

  constructor(code: number | string, message?: string, uncertain = false, retryAfter: number | null = null) {
    super(lookupMessage(errorMessages, String(code)) ?? message ?? 'Не удалось выполнить запрос. Попробуйте позже.');
    this.name = 'ApiError';
    this.code = code;
    this.uncertain = uncertain;
    this.retryAfter = retryAfter;
  }
}

const mutationPaths = new Set(['/api/task/create', '/api/task/repair', '/api/card/disable']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function request<T>(path: string, body?: object, signal?: AbortSignal): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 35_000);
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) controller.abort();
  const uncertain = mutationPaths.has(path);

  try {
    const response = await fetch(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: 'no-store',
      credentials: 'same-origin',
      signal: controller.signal,
    });
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new ApiError('INVALID_RESPONSE', undefined, uncertain);
    }
    if (!isRecord(payload)) throw new ApiError('INVALID_RESPONSE', undefined, uncertain);
    if (path === '/api/config') {
      if (!response.ok || typeof payload.configured !== 'boolean') {
        throw new ApiError('INVALID_RESPONSE');
      }
      return payload as unknown as T;
    }
    if ((typeof payload.code !== 'number' && typeof payload.code !== 'string') || typeof payload.msg !== 'string' || !Object.hasOwn(payload, 'data')) {
      throw new ApiError('INVALID_RESPONSE', undefined, uncertain);
    }
    if (payload.code !== 0) {
      const retryHeader = response.headers.get('Retry-After');
      const retry = retryHeader !== null && retryHeader.trim() !== '' ? Number(retryHeader) : NaN;
      const ambiguous = payload.uncertain === true || (uncertain && response.status >= 500 && payload.code !== 'NOT_CONFIGURED');
      throw new ApiError(payload.code, payload.msg, ambiguous, Number.isFinite(retry) && retry >= 0 ? Math.ceil(retry) : null);
    }
    if (!response.ok) throw new ApiError('UPSTREAM_UNAVAILABLE', undefined, uncertain);
    return payload.data as T;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (signal?.aborted) throw error;
    throw new ApiError(controller.signal.aborted ? 'UPSTREAM_TIMEOUT' : 'NETWORK_ERROR', undefined, uncertain);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

async function mutate<T>(kind: OperationKind, key: string, run: () => Promise<T>): Promise<T> {
  const blocked = beginOperation(kind, key);
  if (blocked) {
    throw new ApiError(blocked === 'pending' ? 'OPERATION_PENDING' : blocked === 'uncertain' ? 'OPERATION_UNCERTAIN' : 'OPERATION_COMPLETED', undefined, blocked === 'uncertain');
  }
  try {
    const data = await run();
    endOperation(kind, key, 'succeeded');
    return data;
  } catch (error) {
    const uncertain = kind !== 'create' || !(error instanceof ApiError) || error.uncertain || String(error.code) === '11508';
    endOperation(kind, key, uncertain ? 'uncertain' : 'failed');
    throw error;
  }
}

function cardOperationSnapshot(cardKey: string) {
  return { create: getOperationState('create', cardKey), disable: getOperationState('disable', cardKey) };
}

function clearCardOperations(cardKey: string, before: ReturnType<typeof cardOperationSnapshot>, reusable = true) {
  if (reusable) resetOperation('create', cardKey, before.create);
  resetOperation('disable', cardKey, before.disable);
}

export const api = {
  config: () => request<PublicConfig>('/api/config'),
  resolveCard: async (cardKey: string) => {
    const before = cardOperationSnapshot(cardKey);
    const result = await request<ResolvedCard>('/api/card/resolve', { card_key: cardKey, vendor: 'claude' });
    if (result.provider === 'rainbow') clearCardOperations(cardKey, before, result.card.available && !result.card.task_id);
    return result;
  },
  inventory: (vendor: Vendor, signal?: AbortSignal) => request<InventoryItem[]>('/api/card/inventory', { vendor }, signal),
  checkCard: async (cardKey: string, vendor?: Vendor) => {
    const before = cardOperationSnapshot(cardKey);
    const result = await request<CardCheckResult>('/api/card/check', { card_key: cardKey, ...(vendor ? { vendor } : {}) });
    clearCardOperations(cardKey, before, result.available && !result.task_id);
    return result;
  },
  batchQuery: async (cardKeys: string[]) => {
    const before = new Map(cardKeys.map(key => [key.trim().toUpperCase(), cardOperationSnapshot(key)]));
    const records = await request<CardRecord[]>('/api/card/batch-query', { card_keys: cardKeys });
    for (const record of records) {
      const previous = before.get(record.card_key.trim().toUpperCase());
      if (previous) clearCardOperations(record.card_key, previous, record.available && record.status === 0);
    }
    return records;
  },
  accountQuery: (account: string) =>
    request<CardRecord[]>('/api/card/account-query', { account }),
  disableCard: (cardKey: string) =>
    mutate('disable', cardKey, () => request<CardRecord>('/api/card/disable', { card_key: cardKey })),
  inspectAccount: (vendor: Vendor, credential: AccountCredential) =>
    request<AccountInspection>(`/api/task/inspect-${vendor}`, credential),
  createTask: (vendor: Vendor, cardKey: string, inspectionKey: string) =>
    mutate('create', cardKey, () => request<Task>('/api/task/create', { vendor, card_key: cardKey, inspection_key: inspectionKey })),
  queryTask: (taskId: string, signal?: AbortSignal) => request<Task>('/api/task/query', { task_id: taskId }, signal),
  repairTask: (taskId: string, cardKey: string, credential: string) =>
    mutate('repair', taskId, () => request<RepairResult>('/api/task/repair', { vendor: 'claude', task_id: taskId, card_key: cardKey, credential })),
};
