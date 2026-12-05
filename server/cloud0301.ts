import express, { type Express, type Request, type Response } from 'express';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Cloud0301Order } from '../src/lib/cloud0301Types.js';
import { readUpstreamJson, upstreamRetryAfter } from './upstream.js';

export interface Cloud0301Options {
  baseUrl: string | null;
  apiKey: string | null;
  apiSecret: string | null;
  storePath: string | null;
  upstreamFetch: typeof fetch;
  timeoutMs: number;
  mutationTimeoutMs: number;
  shutdownSignal?: AbortSignal;
}

export class Cloud0301Error extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly uncertain = false,
    readonly retryAfter: string | null = null, readonly clientOrderId?: string) { super(message); }
}

export interface Cloud0301Result {
  status: number;
  payload: Record<string, unknown>;
  retryAfter: string | null;
}

const prefix = '/api/providers/cloud0301';
const orderStates = new Set(['processing', 'completed', 'returned', 'failed']);
const progressStates = new Set(['done', 'active', 'pending', 'ended']);
const cdkStates = new Set(['active', 'used', 'disabled', 'expired', 'not_found']);
const clientIdPattern = /^[A-Za-z0-9._:-]{1,64}$/;
const orderIdPattern = /^[A-Za-z0-9._:-]{1,128}$/;
const codePattern = /^[a-zA-Z0-9_.:-]{0,128}$/;
const maxResponseBytes = 2 * 1024 * 1024;

const reasonMessages: Record<string, string> = {
  recharge_succeeded: 'Тариф успешно активирован.',
  session_invalid: 'Сервис активации не смог подтвердить сессию аккаунта. Получите свежую сессию ChatGPT.',
  account_already_subscribed: 'На аккаунте уже есть активная подписка.',
  account_billing_region_incompatible: 'Платёжный регион аккаунта не поддерживает этот тариф. Используйте другой аккаунт.',
  account_payment_restricted: 'На аккаунте действуют ограничения оплаты. Используйте другой аккаунт.',
  account_risk_control: 'На аккаунте действуют ограничения безопасности. Повторите позже или используйте другой аккаунт.',
  payment_method_declined: 'Платёж отклонён. Списания не было.',
  payment_resources_unavailable: 'Платёжный канал временно недоступен. Повторите позже.',
  verification_service_unavailable: 'Сервис проверки временно недоступен. Повторите позже.',
  system_temporarily_unstable: 'Система временно нестабильна. Повторите позже.',
  network_timeout: 'Сеть поставщика временно недоступна. Списания не было.',
  no_charge_cdk_returned: 'Активация не выполнена. Списания не было, ключ возвращён.',
  no_charge_unattributed: 'Списания не было. Причина сбоя уточняется.',
  payment_outcome_unknown: 'Результат оплаты уточняется. Не отправляйте заказ повторно.',
  evidence_incomplete: 'Идёт дополнительная проверка. Не отправляйте заказ повторно.',
  cdk_return_failed: 'Списания не было. Возврат ключа ещё обрабатывается; не отправляйте заказ повторно.',
  task_closed: 'Заказ закрыт. Обратитесь в поддержку для проверки.',
};
const errorMessages: Record<string, string> = {
  invalid_request: 'Некорректные параметры запроса.', invalid_client_order_id: 'Некорректный номер заказа.',
  invalid_cdk_code: 'Некорректный ключ активации.', invalid_session: 'Вставьте JSON сеанса ChatGPT с accessToken.',
  session_invalid: reasonMessages.session_invalid,
  session_expired: 'Сервис активации сообщил, что сессия истекла. Получите свежую сессию ChatGPT.',
  cdk_not_found: 'Ключ активации не найден.', cdk_used: 'Ключ уже использован.', cdk_disabled: 'Ключ отключён.',
  cdk_expired: 'Срок действия ключа истёк.', cdk_unavailable: 'Ключ сейчас недоступен.',
  account_already_subscribed: reasonMessages.account_already_subscribed,
  account_plan_incompatible: 'Текущая подписка аккаунта несовместима с выбранным тарифом.',
  account_not_eligible: 'Этот тариф недоступен для аккаунта.',
  client_order_id_conflict: 'Номер заказа уже принадлежит другому ключу.',
  request_in_progress: 'Исходный запрос ещё обрабатывается. Дождитесь результата.',
  conflict_retry: 'Состояние заказа изменилось. Проверьте исходный заказ позже.',
  session_too_large: 'Сеанс слишком большой.', plan_unavailable: 'Тариф временно недоступен.',
  order_not_found: 'Заказ не найден.', rate_limited: 'Превышен лимит запросов. Повторите позже.',
  too_many_auth_failures: 'Поставщик временно ограничил запросы. Повторите позже.',
};

function record(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function text(value: unknown, max = 8192): value is string { return typeof value === 'string' && value.length <= max; }
function nonempty(value: unknown, max = 8192): value is string { return text(value, max) && value.trim().length > 0; }
function cdk(value: unknown): value is string { return nonempty(value, 2048) && !/[\x00-\x1f\x7f]/.test(value); }
function clientId(value: unknown): value is string { return typeof value === 'string' && clientIdPattern.test(value); }
function orderId(value: unknown): value is string { return typeof value === 'string' && orderIdPattern.test(value); }
function only(value: Record<string, unknown>, fields: string[]) { return Object.keys(value).every(key => fields.includes(key)); }
function date(value: unknown): value is string { return text(value, 64) && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(value) && Number.isFinite(Date.parse(value)); }
function optional(value: Record<string, unknown>, key: string, check: (value: unknown) => boolean) { return value[key] === undefined || check(value[key]); }
function sha(value: string | Buffer) { return createHash('sha256').update(value).digest('hex'); }
function hmac(secret: string, value: string) { return createHmac('sha256', secret).update(value).digest('hex'); }
function constantEqual(left: string, right: string) { const a = Buffer.from(left); const b = Buffer.from(right); return a.length === b.length && timingSafeEqual(a, b); }

export function cloud0301BaseUrl(value: string | undefined): string | null {
  if (!value?.trim() || value.trim().toLowerCase() === 'disabled') return null;
  try {
    const url = new URL(value.trim());
    const path = url.pathname.replace(/\/+$/, '');
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash
      || (path !== '' && path !== '/api/open/v1')) return null;
    return `${url.origin}/api/open/v1`;
  } catch { return null; }
}

export function cloud0301Configured(options: Cloud0301Options): boolean {
  return Boolean(options.baseUrl && options.apiKey && options.apiSecret && !/[\r\n]/.test(options.apiKey));
}

function sanitizeOrder(value: unknown): Cloud0301Order | null {
  if (!record(value) || !orderId(value.order_id) || !clientId(value.client_order_id) || !nonempty(value.plan, 128)
    || !orderStates.has(value.status as string) || !text(value.reason_code, 128) || !codePattern.test(value.reason_code)
    || !text(value.message) || typeof value.cdk_returned !== 'boolean' || !date(value.created_at) || !date(value.updated_at)
    || (value.finished_at !== null && !date(value.finished_at)) || !Array.isArray(value.progress) || value.progress.length > 100) return null;
  const progress = [];
  for (const entry of value.progress) {
    if (!record(entry) || !nonempty(entry.step, 128) || !codePattern.test(entry.step)
      || !progressStates.has(entry.status as string) || (entry.at !== null && !date(entry.at))) return null;
    progress.push({ step: entry.step, status: entry.status as Cloud0301Order['progress'][number]['status'], at: entry.at as string | null });
  }
  const status = value.status as Cloud0301Order['status'];
  const message = (Object.hasOwn(reasonMessages, value.reason_code) ? reasonMessages[value.reason_code] : undefined) ?? (status === 'processing' ? 'Заказ выполняется. Дождитесь результата и не отправляйте его повторно.'
    : status === 'completed' ? 'Тариф успешно активирован.' : value.cdk_returned ? 'Заказ завершён, ключ возвращён.' : 'Заказ закрыт. Обратитесь в поддержку.');
  return { order_id: value.order_id, client_order_id: value.client_order_id, plan: value.plan, status,
    reason_code: value.reason_code, message, cdk_returned: value.cdk_returned, created_at: value.created_at,
    updated_at: value.updated_at, finished_at: value.finished_at as string | null, progress };
}

function safeErrorMessage(code: string) {
  if (Object.hasOwn(errorMessages, code)) return errorMessages[code];
  if (['missing_auth', 'invalid_timestamp', 'invalid_nonce', 'invalid_signature', 'timestamp_expired', 'nonce_reused', 'key_disabled', 'ip_not_allowed'].includes(code)) {
    return 'Поставщик отклонил авторизацию сервера. Обратитесь к оператору сайта.';
  }
  return 'Поставщик временно не смог обработать запрос. Повторите позже.';
}

function sanitize(path: string, payload: unknown, status: number): Record<string, unknown> | null {
  if (!record(payload)) return null;
  if (status >= 300) return nonempty(payload.code, 128) && codePattern.test(payload.code) && text(payload.message)
    ? { code: payload.code, message: safeErrorMessage(payload.code) } : null;
  if (path === '/ping') return payload.ok === true && nonempty(payload.key_name, 256) && date(payload.server_time)
    ? { ok: true, server_time: payload.server_time } : null;
  if (path === '/capacity') {
    if (typeof payload.available !== 'boolean' || typeof payload.paused !== 'boolean' || !record(payload.plans)
      || Object.keys(payload.plans).length > 100 || !Object.entries(payload.plans).every(([key, value]) => nonempty(key, 128) && ['ok', 'low', 'out'].includes(value as string))) return null;
    return { available: payload.available, paused: payload.paused, plans: { ...payload.plans } };
  }
  if (path === '/cdk/verify') {
    if (!cdk(payload.cdk_code) || typeof payload.valid !== 'boolean' || !text(payload.plan, 128)
      || !cdkStates.has(payload.status as string) || !text(payload.reason_code, 128) || !codePattern.test(payload.reason_code)
      || !text(payload.expires_at, 64) || !text(payload.message) || payload.valid !== (payload.status === 'active')) return null;
    const message = payload.status === 'active' ? 'Ключ доступен для активации.' : safeErrorMessage(`cdk_${payload.status}`);
    return { cdk_code: payload.cdk_code, valid: payload.valid, plan: payload.plan, status: payload.status,
      reason_code: payload.reason_code, expires_at: payload.expires_at, message };
  }
  if (path === '/orders/query') {
    if (!Array.isArray(payload.orders) || payload.orders.length > 100 || !Array.isArray(payload.not_found)
      || payload.not_found.length > 100 || !payload.not_found.every(orderId)) return null;
    const orders = payload.orders.map(sanitizeOrder);
    return orders.every(Boolean) ? { orders, not_found: payload.not_found } : null;
  }
  const order = sanitizeOrder(payload.order);
  if (!order || (path === '/orders' && typeof payload.duplicate !== 'boolean')) return null;
  return { order, ...(path === '/orders' ? { duplicate: payload.duplicate } : {}) };
}

function requestSecrets(body: unknown, options: Cloud0301Options): string[] {
  const values = [options.apiKey, options.apiSecret];
  if (record(body) && body.session !== undefined) {
    let session: unknown = body.session;
    if (typeof session === 'string') { try { session = JSON.parse(session); } catch { session = null; } }
    if (record(session) && typeof session.accessToken === 'string') values.push(session.accessToken);
  }
  return values.filter((value): value is string => typeof value === 'string' && value.length >= 4);
}

/** The signed serialized bytes are also the exact bytes sent; requests are never automatically retried. */
export async function cloud0301Request(options: Cloud0301Options, path: string, method: 'GET' | 'POST', body?: unknown): Promise<Cloud0301Result> {
  if (!cloud0301Configured(options)) throw new Cloud0301Error(503, 'NOT_CONFIGURED', 'Оператор сайта ещё не подключил этого поставщика.');
  const mutation = path === '/orders' && method === 'POST';
  const controller = new AbortController();
  const abort = () => controller.abort();
  options.shutdownSignal?.addEventListener('abort', abort, { once: true });
  if (options.shutdownSignal?.aborted) controller.abort();
  const timer = setTimeout(abort, mutation ? options.mutationTimeoutMs : options.timeoutMs);
  try {
    const url = new URL(`${options.baseUrl}${path}`);
    const raw = method === 'GET' ? '' : JSON.stringify(body);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = randomUUID().replaceAll('-', '');
    const signature = hmac(options.apiSecret!, [method, url.pathname, timestamp, nonce, sha(raw)].join('\n'));
    const response = await options.upstreamFetch(url.toString(), { method, headers: { Accept: 'application/json', 'Content-Type': 'application/json',
      'X-Api-Key': options.apiKey!, 'X-Timestamp': timestamp, 'X-Nonce': nonce, 'X-Signature': signature },
      ...(method === 'POST' ? { body: raw } : {}), signal: controller.signal, redirect: 'error' });
    let payload: unknown;
    try { payload = await readUpstreamJson(response, maxResponseBytes); }
    catch (error) {
      if (controller.signal.aborted) throw error;
      throw new Cloud0301Error(502, 'UPSTREAM_INVALID_RESPONSE', 'Поставщик вернул некорректный ответ.', mutation, upstreamRetryAfter(response));
    }
    const clean = sanitize(path, payload, response.status);
    if (!clean || requestSecrets(body, options).some(secret => JSON.stringify(clean).includes(secret))) {
      throw new Cloud0301Error(502, 'UPSTREAM_INVALID_RESPONSE', 'Поставщик вернул некорректный ответ.', mutation, upstreamRetryAfter(response));
    }
    return { status: response.status, payload: clean, retryAfter: upstreamRetryAfter(response) };
  } catch (error) {
    if (error instanceof Cloud0301Error) throw error;
    throw new Cloud0301Error(controller.signal.aborted ? 504 : 502, controller.signal.aborted ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_UNAVAILABLE',
      controller.signal.aborted ? 'Поставщик не ответил вовремя.' : 'Не удалось получить ответ от поставщика.', mutation);
  } finally { clearTimeout(timer); options.shutdownSignal?.removeEventListener('abort', abort); }
}

type Attempt = { client_order_id: string; account_hashes: string[]; order_id?: string; order?: Cloud0301Order; seq: number; event_id?: string;
  phase: 'pending' | 'accepted' | 'rejected' | 'uncertain' };
function unfinished(attempt: Attempt) { return attempt.phase === 'pending' || attempt.phase === 'uncertain' || attempt.order?.status === 'processing'; }
type StoredData = { version: 1; salt: string; merchant: string; entries: Record<string, Attempt[]> };

/** Single-process ledger. Disk commits precede creation calls and never contain the CDK or session. */
class Ledger {
  private data?: StoredData;
  private loading?: Promise<void>;
  private writes: Promise<void> = Promise.resolve();
  readonly active = new Set<string>();
  readonly activeAccounts = new Set<string>();
  readonly nonces = new Map<string, { signature: string; at: number }>();
  constructor(private readonly options: Cloud0301Options) {}
  async ready() {
    if (!this.loading) this.loading = this.load();
    try { await this.loading; }
    catch { throw new Cloud0301Error(503, 'STORE_UNAVAILABLE', 'Хранилище заказов недоступно. Обратитесь к оператору сайта.'); }
  }
  private async load() {
    if (!this.options.storePath) throw new Error('No durable store configured');
    try {
      const raw = await readFile(this.options.storePath, 'utf8');
      if (Buffer.byteLength(raw) > 32 * 1024 * 1024) throw new Error('Ledger too large');
      const value: unknown = JSON.parse(raw);
      if (!record(value) || !only(value, ['version', 'salt', 'merchant', 'entries']) || value.version !== 1
        || !text(value.salt, 64) || !/^[a-f0-9]{64}$/.test(value.salt) || !record(value.entries)
        || value.merchant !== hmac(value.salt, this.options.apiKey ?? '')) throw new Error('Invalid ledger or merchant');
      const clients = new Set<string>(); const ids = new Set<string>();
      for (const [key, attempts] of Object.entries(value.entries)) {
        if (!/^[a-f0-9]{64}$/.test(key) || !Array.isArray(attempts) || !attempts.length || attempts.length > 1000) throw new Error('Invalid entries');
        for (const attempt of attempts) {
          if (!record(attempt) || !only(attempt, ['client_order_id', 'account_hashes', 'order_id', 'order', 'seq', 'event_id', 'phase'])
            || !clientId(attempt.client_order_id) || clients.has(attempt.client_order_id) || !Number.isSafeInteger(attempt.seq)
            || !Array.isArray(attempt.account_hashes) || attempt.account_hashes.length < 1 || attempt.account_hashes.length > 100
            || !attempt.account_hashes.every(value => text(value, 64) && /^[a-f0-9]{64}$/.test(value))
            || (attempt.seq as number) < -1 || !['pending', 'accepted', 'rejected', 'uncertain'].includes(attempt.phase as string)
            || !optional(attempt, 'order_id', orderId) || !optional(attempt, 'event_id', field => nonempty(field, 256))) throw new Error('Invalid attempt');
          if (attempt.order !== undefined) {
            const order = sanitizeOrder(attempt.order);
            if (!order || order.client_order_id !== attempt.client_order_id || order.order_id !== attempt.order_id) throw new Error('Invalid snapshot');
            attempt.order = order;
          }
          if (attempt.order_id !== undefined) { if (ids.has(attempt.order_id as string)) throw new Error('Duplicate order'); ids.add(attempt.order_id as string); }
          clients.add(attempt.client_order_id);
        }
      }
      this.data = value as unknown as StoredData;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const salt = randomBytes(32).toString('hex');
      this.data = { version: 1, salt, merchant: hmac(salt, this.options.apiKey ?? ''), entries: {} };
      // Initialization is committed during the first update, before any creation request.
    }
  }
  hash(key: string) { return hmac(this.data!.salt, key.trim()); }
  sessionHashes(session: unknown) {
    const value = (typeof session === 'string' ? JSON.parse(session) : session) as Record<string, unknown>;
    const user = record(value.user) ? value.user : {};
    const account = record(value.account) ? value.account : {};
    const identity = nonempty(user.id, 1024) ? `id:${user.id}` : nonempty(user.email, 320) ? `email:${user.email.trim().toLowerCase()}`
      : nonempty(value.email, 320) ? `email:${value.email.trim().toLowerCase()}` : nonempty(account.id, 1024) ? `account:${account.id}` : `token:${value.accessToken}`;
    return [hmac(this.data!.salt, identity), hmac(this.data!.salt, `token:${value.accessToken}`)];
  }
  attempts(key: string) { return this.data!.entries[this.hash(key)] ?? []; }
  current(key: string) { return this.attempts(key).at(-1); }
  find(key: string, id: string, client = false) { return this.attempts(key).find(attempt => client ? attempt.client_order_id === id : attempt.order_id === id); }
  all() { return Object.values(this.data!.entries).flat(); }
  async update(change: (data: StoredData) => void) {
    await this.ready();
    const action = this.writes.then(async () => {
      const draft = structuredClone(this.data!);
      change(draft);
      const serialized = JSON.stringify(draft);
      if (Buffer.byteLength(serialized) > 32 * 1024 * 1024) throw new Cloud0301Error(503, 'STORE_FULL', 'Хранилище заказов заполнено. Обратитесь к оператору сайта.');
      const path = this.options.storePath!;
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const temporary = `${path}.${randomUUID()}.tmp`;
      let file;
      try {
        file = await open(temporary, 'wx', 0o600);
        await file.writeFile(serialized);
        await file.sync();
        await file.close(); file = undefined;
        await rename(temporary, path);
        const directory = await open(dirname(path), 'r');
        try { await directory.sync(); } finally { await directory.close(); }
        this.data = draft;
      } finally { await file?.close(); await unlink(temporary).catch(() => {}); }
    });
    this.writes = action.catch(() => {});
    try { await action; }
    catch (error) {
      if (error instanceof Cloud0301Error) throw error;
      throw new Cloud0301Error(503, 'STORE_UNAVAILABLE', 'Не удалось сохранить состояние заказа. Проверьте его перед повторной отправкой.', true);
    }
  }
  async saveOrder(key: string, client: string, order: Cloud0301Order, expectedSeq?: number) {
    return this.saveOrderHash(this.hash(key), client, order, expectedSeq);
  }
  async saveOrderHash(hash: string, client: string, order: Cloud0301Order, expectedSeq?: number) {
    const attempt = this.data!.entries[hash]?.find(value => value.client_order_id === client);
    if (!attempt || order.client_order_id !== client || (attempt.order_id && attempt.order_id !== order.order_id)
      || this.all().some(other => other.client_order_id !== client && other.order_id === order.order_id)) {
      throw new Cloud0301Error(502, 'UPSTREAM_IDENTITY_MISMATCH', 'Поставщик вернул заказ с другим номером.');
    }
    await this.update(data => {
      const current = data.entries[hash]?.find(entry => entry.client_order_id === client);
      if (!current) throw new Cloud0301Error(502, 'UPSTREAM_IDENTITY_MISMATCH', 'Не удалось сопоставить заказ.');
      if ((current.order_id && current.order_id !== order.order_id) || order.client_order_id !== client
        || Object.values(data.entries).flat().some(other => other.client_order_id !== client && other.order_id === order.order_id)) {
        throw new Cloud0301Error(502, 'UPSTREAM_IDENTITY_MISMATCH', 'Поставщик вернул заказ с другим номером.');
      }
      // A callback received while the read was in flight is newer than that read, even within the same second.
      if ((expectedSeq !== undefined && current.seq > expectedSeq) || (current.order && Date.parse(order.updated_at) < Date.parse(current.order.updated_at))) return;
      current.order_id = order.order_id; current.order = order; current.phase = 'accepted';
    });
    return this.data!.entries[hash].find(value => value.client_order_id === client)!.order!;
  }
  async reconcile(options: Cloud0301Options, accountHashes: string[], keyHash: string, client?: string) {
    const matches = Object.entries(this.data!.entries).flatMap(([hash, attempts]) => attempts.map(attempt => ({ hash, attempt })))
      .filter(({ hash, attempt }) => attempt.client_order_id !== client && unfinished(attempt)
        && (hash === keyHash || accountHashes.some(value => attempt.account_hashes.includes(value)))
        && (hash === keyHash || !this.active.has(hash)));
    const deadline = performance.now() + options.timeoutMs;
    for (const { hash, attempt } of matches) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new Cloud0301Error(504, 'UPSTREAM_TIMEOUT', 'Не удалось уточнить состояние предыдущего заказа.', true);
      const result = await cloud0301Request({ ...options, timeoutMs: remaining }, `/client-orders/${encodeURIComponent(attempt.client_order_id)}`, 'GET');
      // An absent read cannot prove a previously dispatched POST did not run.
      if (result.status === 404 && result.payload.code === 'order_not_found') continue;
      if (result.status >= 300) throw resultError(result, true);
      await this.saveOrderHash(hash, attempt.client_order_id, result.payload.order as unknown as Cloud0301Order, attempt.seq);
    }
  }
  async callbackOrder(order: Cloud0301Order, seq: number, eventId: string) {
    const entry = Object.entries(this.data!.entries).find(([, attempts]) => attempts.some(attempt => attempt.client_order_id === order.client_order_id));
    if (!entry) return;
    const attempt = entry[1].find(attempt => attempt.client_order_id === order.client_order_id)!;
    if (seq <= attempt.seq) return;
    if ((attempt.order_id && attempt.order_id !== order.order_id) || this.all().some(other => other.client_order_id !== order.client_order_id && other.order_id === order.order_id)) {
      throw new Cloud0301Error(400, 'invalid_request', 'Номер заказа не совпадает.');
    }
    await this.update(data => {
      const current = data.entries[entry[0]].find(value => value.client_order_id === order.client_order_id)!;
      if (seq <= current.seq) return;
      if ((current.order_id && current.order_id !== order.order_id) || Object.values(data.entries).flat().some(other => other.client_order_id !== order.client_order_id && other.order_id === order.order_id)) {
        throw new Cloud0301Error(400, 'invalid_request', 'Номер заказа не совпадает.');
      }
      current.order = order; current.order_id = order.order_id; current.seq = seq; current.event_id = eventId; current.phase = 'accepted';
    });
  }
}

const ledgers = new WeakMap<Cloud0301Options, Ledger>();
function ledgerFor(options: Cloud0301Options) { let ledger = ledgers.get(options); if (!ledger) { ledger = new Ledger(options); ledgers.set(options, ledger); } return ledger; }

function fail(res: Response, error: Cloud0301Error) {
  if (error.retryAfter) res.setHeader('Retry-After', error.retryAfter);
  return res.status(error.status).json({ code: error.code, message: error.message,
    ...(error.uncertain ? { uncertain: true } : {}), ...(error.clientOrderId ? { client_order_id: error.clientOrderId } : {}) });
}
function resultError(result: Cloud0301Result, uncertain = false, clientOrderId?: string) {
  return new Cloud0301Error(result.status, String(result.payload.code), String(result.payload.message), uncertain, result.retryAfter, clientOrderId);
}
function sessionValid(value: unknown): boolean {
  if (typeof value === 'string') {
    if (!nonempty(value, 1_000_000)) return false;
    try { return sessionValid(JSON.parse(value)); } catch { return false; }
  }
  return record(value) && nonempty(value.accessToken, 1_000_000) && Buffer.byteLength(JSON.stringify(value)) <= 1_000_000;
}
function hasQuery(req: Request) { return Object.keys(req.query).length > 0; }
function validJson(req: Request) { return req.is('application/json') && record(req.body) && !hasQuery(req); }

async function lookup(options: Cloud0301Options, ledger: Ledger, key: string, id: string, client: boolean) {
  const attempt = ledger.find(key, id, client);
  if (!attempt) throw new Cloud0301Error(404, 'order_not_found', errorMessages.order_not_found);
  const result = await cloud0301Request(options, `${client ? '/client-orders/' : '/orders/'}${encodeURIComponent(id)}`, 'GET');
  if (result.status >= 300) throw resultError(result);
  const order = result.payload.order as unknown as Cloud0301Order;
  if (order.client_order_id !== attempt.client_order_id || (!client && order.order_id !== id)) {
    throw new Cloud0301Error(502, 'UPSTREAM_IDENTITY_MISMATCH', 'Поставщик вернул заказ с другим номером.');
  }
  const latest = await ledger.saveOrder(key, attempt.client_order_id, order, attempt.seq);
  return { ...result, payload: { order: latest } };
}

async function verify(options: Cloud0301Options, key: string, enrich = true): Promise<Cloud0301Result> {
  const deadline = performance.now() + options.timeoutMs;
  const result = await cloud0301Request(options, '/cdk/verify', 'POST', { cdk_code: key });
  if (result.status >= 300) return result;
  if (result.payload.cdk_code !== key) throw new Cloud0301Error(502, 'UPSTREAM_IDENTITY_MISMATCH', 'Поставщик вернул другой ключ активации.');
  if (!enrich || !options.storePath) return result;
  const ledger = ledgerFor(options); await ledger.ready();
  let attempt = ledger.current(key);
  if (attempt) {
    // A used CDK can contradict an earlier refusal; read the locally bound ID before declaring it lost.
    if (attempt.phase !== 'rejected' || result.payload.status === 'used') {
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new Cloud0301Error(504, 'UPSTREAM_TIMEOUT', 'Поставщик не ответил вовремя.', !attempt.order, null, attempt.client_order_id);
      try {
        await lookup({ ...options, timeoutMs: remaining }, ledger, key, attempt.client_order_id, true);
        attempt = ledger.current(key)!;
      } catch (error) {
        if (!(error instanceof Cloud0301Error) || error.status !== 404 || error.code !== 'order_not_found') throw error;
        // An absent result does not resolve a previously dispatched creation call.
      }
    }
    result.payload.client_order_id = attempt.client_order_id;
    if (attempt.order) result.payload.order = attempt.order;
    if (attempt.phase === 'pending' || attempt.phase === 'uncertain') result.payload.uncertain = true;
  }
  return result;
}

export async function detectCloud0301Card(options: Cloud0301Options, key: string) {
  const result = await verify(options, key.trim());
  return { recognized: result.status < 300 && result.payload.status !== 'not_found',
    missing: (result.status < 300 && result.payload.status === 'not_found') || (result.status === 404 && result.payload.code === 'cdk_not_found'), result };
}

async function createOrder(options: Cloud0301Options, body: Record<string, unknown>) {
  const preflightDeadline = performance.now() + options.timeoutMs;
  const key = (body.cdk_code as string).trim();
  const ledger = ledgerFor(options); await ledger.ready();
  const hash = ledger.hash(key);
  const hashes = ledger.sessionHashes(body.session);
  const ownUncertain = () => ledger.attempts(key).some(unfinished);
  // All reads before dispatch share one budget; the creation POST keeps its own full timeout.
  const preflightOptions = (): Cloud0301Options => {
    const remaining = preflightDeadline - performance.now();
    if (remaining <= 0) throw new Cloud0301Error(504, 'UPSTREAM_TIMEOUT', 'Не удалось завершить проверку перед отправкой заказа.', ownUncertain());
    return { ...options, timeoutMs: remaining };
  };
  if (ledger.active.has(hash)) throw new Cloud0301Error(409, 'request_in_progress', errorMessages.request_in_progress, true, null, ledger.current(key)?.client_order_id);
  ledger.active.add(hash);
  if (hashes.some(value => ledger.activeAccounts.has(value))) {
    ledger.active.delete(hash);
    throw new Cloud0301Error(409, 'ACCOUNT_ORDER_IN_PROGRESS', 'Для этого аккаунта уже отправляется другой заказ. Дождитесь результата.', ownUncertain());
  }
  hashes.forEach(value => ledger.activeAccounts.add(value));
  let client: string | undefined;
  let submitted = false;
  try {
    let current = ledger.current(key);
    if (body.client_order_id !== undefined && !current) {
      throw new Cloud0301Error(409, 'client_order_id_conflict', 'Используйте номер заказа, ранее выданный сайтом для этого ключа.');
    }
    if (body.client_order_id !== undefined && current && body.client_order_id !== current.client_order_id) {
      throw new Cloud0301Error(409, 'client_order_id_conflict', 'Для этого ключа уже сохранён другой номер заказа.');
    }
    if (current && current.phase !== 'rejected') {
      try {
        const existing = await lookup(preflightOptions(), ledger, key, current.client_order_id, true);
        current = ledger.current(key)!;
        if (!body.new_attempt) return { ...existing, payload: { ...existing.payload, duplicate: true } };
        const order = current.order!;
        if (!['returned', 'failed'].includes(order.status) || !order.cdk_returned) {
          throw new Cloud0301Error(409, 'NEW_ATTEMPT_FORBIDDEN', 'Дождитесь результата и подтверждённого возврата ключа.', order.status === 'processing', null, current.client_order_id);
        }
      } catch (error) {
        if (!(error instanceof Cloud0301Error) || error.status !== 404 || error.code !== 'order_not_found') throw error;
        if (current.order || body.new_attempt) throw new Cloud0301Error(409, 'ORDER_STATE_UNKNOWN', 'Результат исходного заказа не подтверждён. Проверьте его позже.', true, null, current.client_order_id);
        // A proven absent order may be submitted again using exactly the reserved id.
      }
    }
    if (body.new_attempt) {
      if (!current?.order || !['returned', 'failed'].includes(current.order.status) || !current.order.cdk_returned) {
        throw new Cloud0301Error(409, 'NEW_ATTEMPT_FORBIDDEN', 'Новая попытка доступна после подтверждённого возврата ключа.');
      }
      const verification = await verify(preflightOptions(), key, false);
      if (verification.status >= 300) throw resultError(verification);
      if (verification.payload.valid !== true) throw new Cloud0301Error(409, 'cdk_unavailable', errorMessages.cdk_unavailable);
      // Refresh immediately before reserving a new attempt; callbacks may have reopened the old order meanwhile.
      current = ledger.current(key)!;
      if (!current.order || !['returned', 'failed'].includes(current.order.status) || !current.order.cdk_returned) {
        throw new Cloud0301Error(409, 'NEW_ATTEMPT_FORBIDDEN', 'Заказ снова обрабатывается. Дождитесь результата.', true);
      }
      current = undefined;
    }
    client = current?.client_order_id ?? `site-${randomUUID()}`;
    await ledger.reconcile(preflightOptions(), hashes, hash, current?.client_order_id);
    const historicalBlocked = (attempts: Attempt[]) => attempts.some(attempt => attempt.client_order_id !== current?.client_order_id && unfinished(attempt));
    if (historicalBlocked(ledger.attempts(key))) throw new Cloud0301Error(409, 'PREVIOUS_ORDER_IN_PROGRESS', 'Предыдущая попытка снова обрабатывается. Дождитесь результата.', true);
    const accountBlocked = (attempt: Attempt) => attempt.client_order_id !== client && hashes.some(value => attempt.account_hashes.includes(value)) && unfinished(attempt);
    if (ledger.all().some(accountBlocked)) throw new Cloud0301Error(409, 'ACCOUNT_ORDER_IN_PROGRESS', 'Для этого аккаунта уже есть незавершённый заказ. Дождитесь результата.', ownUncertain());
    if (!current && !body.new_attempt) {
      const verification = await verify(preflightOptions(), key, false);
      if (verification.status >= 300) throw resultError(verification);
      if (verification.payload.valid !== true) {
        const status = String(verification.payload.status);
        const code = `cdk_${status}`;
        throw new Cloud0301Error(status === 'not_found' ? 404 : 409, code, safeErrorMessage(code));
      }
    }
    if (!current) {
      if (ledger.all().some(attempt => attempt.client_order_id === client)) throw new Cloud0301Error(409, 'client_order_id_conflict', errorMessages.client_order_id_conflict);
      await ledger.update(data => {
        if (Object.values(data.entries).flat().some(accountBlocked)) throw new Cloud0301Error(409, 'ACCOUNT_ORDER_IN_PROGRESS', 'Для этого аккаунта уже есть незавершённый заказ. Дождитесь результата.', ownUncertain());
        const attempts = data.entries[hash] ?? [];
        if (historicalBlocked(attempts)) throw new Cloud0301Error(409, 'PREVIOUS_ORDER_IN_PROGRESS', 'Предыдущая попытка снова обрабатывается. Дождитесь результата.', true);
        // A callback may have changed the old result after the last network check.
        const old = attempts.at(-1);
        if (body.new_attempt && (!old?.order || !['returned', 'failed'].includes(old.order.status) || !old.order.cdk_returned)) {
          throw new Cloud0301Error(409, 'NEW_ATTEMPT_FORBIDDEN', 'Заказ снова обрабатывается. Дождитесь результата.', true);
        }
        if (attempts.length >= 1000) throw new Cloud0301Error(409, 'TOO_MANY_ATTEMPTS', 'Обратитесь к оператору сайта для проверки ключа.');
        data.entries[hash] = [...attempts, { client_order_id: client!, account_hashes: [...new Set(hashes)], seq: -1, phase: 'pending' }];
      });
    } else await ledger.update(data => {
      if (Object.values(data.entries).flat().some(accountBlocked)) throw new Cloud0301Error(409, 'ACCOUNT_ORDER_IN_PROGRESS', 'Для этого аккаунта уже есть незавершённый заказ. Дождитесь результата.', ownUncertain());
      if (historicalBlocked(data.entries[hash])) throw new Cloud0301Error(409, 'PREVIOUS_ORDER_IN_PROGRESS', 'Предыдущая попытка снова обрабатывается. Дождитесь результата.', true);
      const attempt = data.entries[hash].find(value => value.client_order_id === client)!;
      const fingerprints = [...new Set([...attempt.account_hashes, ...hashes])];
      if (fingerprints.length > 100) throw new Cloud0301Error(409, 'TOO_MANY_ATTEMPTS', 'Слишком много изменений аккаунта для этого заказа. Обратитесь к оператору сайта.');
      attempt.phase = 'pending'; attempt.account_hashes = fingerprints;
    });
    submitted = true;
    const creationSeq = ledger.find(key, client, true)!.seq;
    const result = await cloud0301Request(options, '/orders', 'POST', { client_order_id: client, cdk_code: key, session: body.session });
    if (result.status >= 300) {
      const uncertain = (result.status >= 500 && result.payload.code !== 'plan_unavailable') || ['request_in_progress', 'conflict_retry', 'client_order_id_conflict'].includes(String(result.payload.code));
      await ledger.update(data => {
        const attempt = data.entries[hash].find(value => value.client_order_id === client)!;
        if (!attempt.order) attempt.phase = uncertain ? 'uncertain' : 'rejected';
      });
      throw resultError(result, uncertain, client);
    }
    const order = result.payload.order as unknown as Cloud0301Order;
    const saved = await ledger.saveOrder(key, client, order, creationSeq);
    return { ...result, payload: { order: saved, duplicate: result.payload.duplicate } };
  } catch (error) {
    if (submitted && error instanceof Cloud0301Error && error.uncertain) {
      await ledger.update(data => { const attempt = data.entries[hash]?.find(value => value.client_order_id === client); if (attempt && !attempt.order) attempt.phase = 'uncertain'; }).catch(() => {});
    }
    // A persisted, authenticated callback proves this exact order exists even if its POST response fails.
    const confirmed = submitted && client ? ledger.find(key, client, true)?.order : undefined;
    if (confirmed) return { status: 200, payload: { order: confirmed, duplicate: true }, retryAfter: null };
    if (error instanceof Cloud0301Error) {
      // Once a POST has left this process, identity or disk failures also leave an uncertain result.
      const boundClient = client && ledger.find(key, client, true) ? client
        : error.clientOrderId && ledger.find(key, error.clientOrderId, true) ? error.clientOrderId : undefined;
      throw new Cloud0301Error(error.status, error.code, error.message, error.uncertain || (submitted && error.status >= 500 && error.code !== 'plan_unavailable'), error.retryAfter, boundClient);
    }
    throw new Cloud0301Error(502, 'UPSTREAM_UNAVAILABLE', 'Не удалось получить ответ от поставщика.', submitted, null, client);
  } finally { ledger.active.delete(hash); hashes.forEach(value => ledger.activeAccounts.delete(value)); }
}

async function queryOrders(options: Cloud0301Options, body: Record<string, unknown>) {
  const ledger = ledgerFor(options); await ledger.ready();
  const keys = (body.cdk_codes as string[]).map(key => key.trim());
  const orderIds = body.order_ids as string[] | undefined ?? [];
  const clients = body.client_order_ids as string[] | undefined ?? [];
  const requested = new Map<string, { key: string; client: string; seq: number }>();
  const unbound = new Set<string>();
  for (const [ids, isClient] of [[orderIds, false], [clients, true]] as const) {
    for (const id of ids) {
      const key = keys.find(value => ledger.find(value, id, isClient));
      if (!key) { unbound.add(id); continue; }
      const attempt = ledger.find(key, id, isClient)!;
      requested.set(id, { key, client: attempt.client_order_id, seq: attempt.seq });
    }
  }
  if (!requested.size) return { status: 200, payload: { orders: [], not_found: [...unbound] }, retryAfter: null };
  const result = await cloud0301Request(options, '/orders/query', 'POST', {
    ...(body.order_ids !== undefined ? { order_ids: orderIds.filter(id => requested.has(id)) } : {}),
    ...(body.client_order_ids !== undefined ? { client_order_ids: clients.filter(id => requested.has(id)) } : {}) });
  if (result.status >= 300) throw resultError(result);
  const orders = result.payload.orders as Cloud0301Order[];
  const missing = result.payload.not_found as string[];
  const seen = new Set<string>();
  const bindings: Array<{ key: string; client: string; seq: number }> = [];
  for (const order of orders) {
    const binding = requested.get(order.order_id) ?? requested.get(order.client_order_id);
    if (!binding || binding.client !== order.client_order_id || seen.has(order.order_id)
      || (ledger.find(binding.key, binding.client, true)!.order_id && ledger.find(binding.key, binding.client, true)!.order_id !== order.order_id)) {
      throw new Cloud0301Error(502, 'UPSTREAM_IDENTITY_MISMATCH', 'Поставщик вернул другой заказ в пакетном ответе.');
    }
    bindings.push(binding); seen.add(order.order_id);
  }
  if (new Set(missing).size !== missing.length || missing.some(id => !requested.has(id) || orders.some(order => order.order_id === id || order.client_order_id === id))
    || [...requested.keys()].some(id => !missing.includes(id) && !orders.some(order => order.order_id === id || order.client_order_id === id))) {
    throw new Cloud0301Error(502, 'UPSTREAM_INVALID_RESPONSE', 'Поставщик вернул неполный пакетный ответ.');
  }
  const snapshots: Cloud0301Order[] = [];
  for (let index = 0; index < orders.length; index++) snapshots.push(await ledger.saveOrder(bindings[index].key, bindings[index].client, orders[index], bindings[index].seq));
  return { ...result, payload: { orders: snapshots, not_found: [...missing, ...unbound] } };
}

/** Must be registered before any JSON parser: the callback signature includes raw bytes and the original query string. */
export function registerCloud0301Callback(app: Express, options: Cloud0301Options) {
  app.all(`${prefix}/callback`, express.raw({ type: 'application/json', limit: '64kb', inflate: false }), async (req, res) => {
    try {
      if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); throw new Cloud0301Error(405, 'METHOD_NOT_ALLOWED', 'Поддерживается только POST.'); }
      if (!cloud0301Configured(options)) throw new Cloud0301Error(503, 'NOT_CONFIGURED', 'Поставщик не подключён.');
      if (!Buffer.isBuffer(req.body)) throw new Cloud0301Error(400, 'invalid_request', 'Требуется тело JSON.');
      const key = req.get('X-Api-Key') ?? '';
      const timestamp = req.get('X-Timestamp') ?? '';
      const nonce = req.get('X-Nonce') ?? '';
      const signature = req.get('X-Signature') ?? '';
      if (!constantEqual(key, options.apiKey!) || !/^\d{1,16}$/.test(timestamp) || !/^[A-Za-z0-9_-]{8,64}$/.test(nonce) || !/^[a-f0-9]{64}$/i.test(signature)) {
        throw new Cloud0301Error(401, 'invalid_signature', 'Подпись уведомления недействительна.');
      }
      const numeric = Number(timestamp);
      const sent = numeric >= 100_000_000_000 ? numeric : numeric * 1000;
      if (!Number.isSafeInteger(numeric) || Math.abs(Date.now() - sent) > 300_000) throw new Cloud0301Error(401, 'timestamp_expired', 'Уведомление устарело.');
      const expected = hmac(options.apiSecret!, ['POST', req.originalUrl, timestamp, nonce, sha(req.body)].join('\n'));
      if (!constantEqual(signature.toLowerCase(), expected)) throw new Cloud0301Error(401, 'invalid_signature', 'Подпись уведомления недействительна.');
      let body: unknown;
      try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(req.body)); } catch { throw new Cloud0301Error(400, 'invalid_request', 'Некорректное тело JSON.'); }
      if (!record(body)) throw new Cloud0301Error(400, 'invalid_request', 'Некорректное уведомление.');
      const ledger = ledgerFor(options);
      for (const [value, entry] of ledger.nonces) if (Date.now() - entry.at > 300_000) ledger.nonces.delete(value);
      const previous = ledger.nonces.get(nonce);
      if (previous && previous.signature !== expected) throw new Cloud0301Error(401, 'nonce_reused', 'Повторно использованный nonce.');
      if (ledger.nonces.size >= 10_000 && !previous) throw new Cloud0301Error(429, 'rate_limited', 'Слишком много уведомлений.');
      if (body.event === 'ping' && body.order === undefined) {
        ledger.nonces.set(nonce, { signature: expected, at: Date.now() }); res.json({ ok: true }); return;
      }
      const order = sanitizeOrder(body.order);
      if (!['order.progress', 'order.finished'].includes(body.event as string) || !order || !Number.isSafeInteger(body.seq)
        || (body.seq as number) < 0 || body.event_id !== `${order.order_id}-${body.seq}` || !date(body.sent_at)
        || requestSecrets(undefined, options).some(secret => JSON.stringify(order).includes(secret))) {
        throw new Cloud0301Error(400, 'invalid_request', 'Некорректное уведомление.');
      }
      await ledger.ready();
      await ledger.callbackOrder(order, body.seq as number, body.event_id as string);
      ledger.nonces.set(nonce, { signature: expected, at: Date.now() });
      res.json({ ok: true });
    } catch (error) { fail(res, error instanceof Cloud0301Error ? error : new Cloud0301Error(503, 'STORE_UNAVAILABLE', 'Не удалось сохранить уведомление.')); }
  });
}

export function registerCloud0301Routes(app: Express, options: Cloud0301Options) {
  app.use(prefix, async (req, res) => {
    try {
      const path = req.path;
      const gets = ['/capacity', '/ping'];
      const posts = ['/cdk/verify', '/orders', '/orders/lookup', '/client-orders/lookup', '/orders/query'];
      const direct = !posts.includes(path) ? /^\/(orders|client-orders)\/([A-Za-z0-9._:-]{1,128})$/.exec(path) : null;
      if (!gets.includes(path) && !posts.includes(path) && !direct) throw new Cloud0301Error(404, 'NOT_FOUND', 'Маршрут API не найден.');
      const expectedMethod = gets.includes(path) || direct ? 'GET' : 'POST';
      if (req.method !== expectedMethod) { res.setHeader('Allow', expectedMethod); throw new Cloud0301Error(405, 'METHOD_NOT_ALLOWED', `Поддерживается только ${expectedMethod}.`); }
      if (!cloud0301Configured(options)) throw new Cloud0301Error(503, 'NOT_CONFIGURED', 'Оператор сайта ещё не подключил этого поставщика.');
      let result: Cloud0301Result;
      if (gets.includes(path)) {
        if (hasQuery(req)) throw new Cloud0301Error(400, 'invalid_request', errorMessages.invalid_request);
        result = await cloud0301Request(options, path, 'GET');
      } else if (direct) {
        const key = req.get('X-Activation-Key');
        if (hasQuery(req) || !cdk(key) || (direct[1] === 'client-orders' && !clientId(direct[2]))) throw new Cloud0301Error(400, 'invalid_request', 'Передайте ключ в заголовке X-Activation-Key.');
        const ledger = ledgerFor(options); await ledger.ready();
        result = await lookup(options, ledger, key.trim(), direct[2], direct[1] === 'client-orders');
      } else {
        if (!validJson(req)) throw new Cloud0301Error(400, 'invalid_request', 'Передайте параметры в теле JSON.');
        const body = req.body as Record<string, unknown>;
        if (path === '/orders/query') {
          const orders = body.order_ids as unknown[] | undefined; const clients = body.client_order_ids as unknown[] | undefined;
          if (!only(body, ['order_ids', 'client_order_ids', 'cdk_codes']) || !optional(body, 'order_ids', value => Array.isArray(value) && value.every(orderId))
            || !optional(body, 'client_order_ids', value => Array.isArray(value) && value.every(clientId)) || (orders?.length ?? 0) + (clients?.length ?? 0) < 1
            || (orders?.length ?? 0) + (clients?.length ?? 0) > 100 || !Array.isArray(body.cdk_codes) || body.cdk_codes.length < 1 || body.cdk_codes.length > 100 || !body.cdk_codes.every(cdk)) {
            throw new Cloud0301Error(400, 'invalid_request', 'Передайте от 1 до 100 номеров заказов и ключи, которым они принадлежат.');
          }
          result = await queryOrders(options, body);
        } else {
          if (!cdk(body.cdk_code)) throw new Cloud0301Error(400, 'invalid_cdk_code', errorMessages.invalid_cdk_code);
          if (path === '/cdk/verify') {
            if (!only(body, ['cdk_code'])) throw new Cloud0301Error(400, 'invalid_request', errorMessages.invalid_request);
            result = await verify(options, body.cdk_code.trim());
          } else if (path === '/orders') {
            if (!only(body, ['cdk_code', 'session', 'client_order_id', 'new_attempt']) || !sessionValid(body.session)
              || !optional(body, 'client_order_id', clientId) || !optional(body, 'new_attempt', value => typeof value === 'boolean')) {
              throw new Cloud0301Error(400, 'invalid_session', errorMessages.invalid_session);
            }
            result = await createOrder(options, body);
          } else {
            const client = path === '/client-orders/lookup'; const id = client ? 'client_order_id' : 'order_id';
            if (!only(body, ['cdk_code', id]) || !(client ? clientId(body[id]) : orderId(body[id]))) throw new Cloud0301Error(400, 'invalid_request', errorMessages.invalid_request);
            const ledger = ledgerFor(options); await ledger.ready();
            result = await lookup(options, ledger, body.cdk_code.trim(), body[id] as string, client);
          }
        }
      }
      if (result.retryAfter) res.setHeader('Retry-After', result.retryAfter);
      res.status(result.status).json(result.payload);
    } catch (error) { fail(res, error instanceof Cloud0301Error ? error : new Cloud0301Error(502, 'UPSTREAM_UNAVAILABLE', 'Не удалось получить ответ от поставщика.')); }
  });
}
