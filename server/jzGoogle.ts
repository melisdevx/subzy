import type { Express, Request, Response } from 'express';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { readUpstreamJson, upstreamRetryAfter } from './upstream.js';
import { jzGoogleRequestSecrets, safeJzGoogleProviderMessage } from '../src/lib/jzGoogleTypes.js';

export interface JzGoogleOptions {
  baseUrl: string | null;
  storePath: string;
  upstreamFetch: typeof fetch;
  timeoutMs: number;
  mutationTimeoutMs: number;
  shutdownSignal?: AbortSignal;
}
export class JzGoogleError extends Error {
  readonly traceId?: string;
  constructor(readonly status: number, readonly code: number | string, message: string,
    readonly uncertain = false, readonly retryAfter?: string, traceId?: string) {
    super(message);
    this.traceId = traceId && /^[a-zA-Z0-9._:-]{1,128}$/.test(traceId) ? traceId : undefined;
  }
}
export type JzGoogleOperation = {
  kind: 'redeem' | 'recycle' | 'cancel-queue';
  phase: 'pending' | 'uncertain' | 'confirmation_required' | 'succeeded' | 'rejected';
  updatedAt: string;
  accountId?: string;
};
type Result = { status: number; payload: Record<string, unknown>; retryAfter?: string; traceId?: string };
type Entry = JzGoogleOperation & { id: string; binding?: string; newCardKey?: string; result?: Record<string, unknown> };
type Store = { version: 1; salt: string; upstream: string; entries: Record<string, Entry> };
const prefix = '/api/providers/jzgoogle';
const plusProduct = 'oai.chatgpt.plus';
const googleProducts = new Set([plusProduct, 'oai.chatgpt.prolite', 'oai.chatgpt.pro']);
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const hashPattern = /^[a-f0-9]{64}$/;
const kinds = new Set(['redeem', 'recycle', 'cancel-queue']);
const phases = new Set(['pending', 'uncertain', 'confirmation_required', 'succeeded', 'rejected']);
const mutationPaths = new Set(['/redeem', '/cardkey/recycle', '/cardkey/cancel-queue']);
const limits: Record<string, number> = { '/inventory-status': 1, '/verify-cardkey': 10, '/redeem': 5,
  '/cards/query': 5, '/cardkey/batch-status': 10, '/cardkey/recycle': 5, '/cardkey/cancel-queue': 10 };
const errorMessages: Record<string, string> = {
  '0': 'success', '40000': 'Операция сейчас недоступна. Проверьте состояние ключа или обратитесь в поддержку.',
  '40001': 'Проверьте параметры запроса.', '60601': 'Ключ не найден.', '60602': 'Ключ уже использован или заблокирован.',
  '60701': 'Привязанные платёжные данные недоступны. Обратитесь в поддержку.',
  '60801': 'Операция с этим ключом уже выполняется. Проверьте её состояние.',
  '60802': 'Plus временно отсутствует в наличии.', '60803': 'Проверьте Account ID или JSON сеанса ChatGPT.',
  '60804': 'На аккаунте уже есть подписка. Подтвердите её замену; продление или сложение сроков не гарантируется.',
  '60805': 'Поставщик сообщил о сбое. Проверьте ключ и аккаунт перед дальнейшими действиями.',
  '60806': 'Ключ находится в исторической очереди. Дождитесь проверки состояния.',
  '50000': 'Поставщик временно недоступен. Проверьте состояние ранее отправленной операции.',
  '429': 'Превышен общий лимит запросов поставщику. Повторите позже.',
  '42900': 'Превышен общий лимит запросов поставщику. Повторите позже.',
};
function record(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function only(value: Record<string, unknown>, fields: string[]) { return Object.keys(value).every(key => fields.includes(key)); }
function text(value: unknown, max = 2048): value is string { return typeof value === 'string' && value.length <= max && !/[\x00-\x1f\x7f]/.test(value); }
function key(value: unknown, max = 2048): value is string { return text(value, max) && value.trim().length > 0 && !/\s/.test(value.trim()); }
function integer(value: unknown): value is number { return Number.isSafeInteger(value) && (value as number) >= 0; }
function date(value: unknown): value is string { return text(value, 80) && /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value)); }
function safeProduct(value: unknown): value is string { return text(value, 128) && /^[a-z0-9._-]+$/.test(value); }
function digest(salt: string, value: string) { return createHmac('sha256', salt).update(value).digest('hex'); }
function publicOperation(entry?: Entry): JzGoogleOperation | null {
  return entry ? { kind: entry.kind, phase: entry.phase, updatedAt: entry.updatedAt,
    ...(entry.accountId ? { accountId: entry.accountId } : {}) } : null;
}
function unresolved(entry?: Entry): boolean { return entry?.phase === 'pending' || entry?.phase === 'uncertain'; }
function payload(code: number | string, data: unknown = null, message?: string): Record<string, unknown> {
  return { code, message: message ?? errorMessages[String(code)] ?? 'Поставщик не смог выполнить запрос. Проверьте состояние операции.', data };
}

export function jzGoogleBaseUrl(value: string | undefined): string | null {
  if (!value?.trim() || value.trim().toLowerCase() === 'disabled') return null;
  try {
    const url = new URL(value.trim());
    const path = url.pathname.replace(/\/+$/, '');
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash
      || !['', '/api/v1'].includes(path)) return null;
    return `${url.origin}/api/v1`;
  } catch { return null; }
}

/** The exact submitted session bytes bind a warning to the original account and card. */
function account(value: unknown): { id: string; raw: string; secrets: string[] } | null {
  if (typeof value !== 'string' || Buffer.byteLength(value) > 1_000_000 || !value.trim()) return null;
  const raw = value.trim();
  if (uuidPattern.test(raw)) return { id: raw, raw, secrets: [] };
  try {
    const session: unknown = JSON.parse(raw);
    if (!record(session) || !record(session.account) || typeof session.account.id !== 'string'
      || !uuidPattern.test(session.account.id)) return null;
    return { id: session.account.id, raw, secrets: jzGoogleRequestSecrets({ accountSession: raw }) };
  } catch { return null; }
}
function safePlan(value: unknown): value is string { return typeof value === 'string' && ['free', 'plus', 'pro', 'team', 'business', 'enterprise', 'edu', 'unknown', 'go'].includes(value); }
function sanitize(path: string, source: unknown, request: Record<string, unknown>, status: number): Record<string, unknown> | null {
  if (!record(source) || !Number.isSafeInteger(source.code) || !text(source.message, 8192) || !Object.hasOwn(source, 'data')) return null;
  const code = source.code as number;
  const data = source.data;
  const secrets = jzGoogleRequestSecrets(request);
  if (status >= 300 && code === 0) return null;
  if (code !== 0) {
    let clean: unknown = null;
    if (code === 60804 && record(data) && data.success === false && data.requireConfirm === true) {
      clean = { success: false, requireConfirm: true, ...(safePlan(data.currentPlan) ? { currentPlan: data.currentPlan } : {}) };
    } else if (code === 60806 && record(data)) {
      clean = { ...(typeof data.queued === 'boolean' ? { queued: data.queued } : {}),
        ...(integer(data.queuePosition) ? { queuePosition: data.queuePosition } : {}),
        ...(safeProduct(data.productId) ? { productId: data.productId } : {}) };
    }
    const providerMessage = safeJzGoogleProviderMessage(source.message, secrets);
    return { ...payload(code, clean), ...(providerMessage ? { providerMessage } : {}) };
  }
  if (path === '/inventory-status') {
    if (!record(data) || !integer(data.plusAvailable) || typeof data.maintenance !== 'boolean') return null;
    const clean: Record<string, unknown> = { plusAvailable: data.plusAvailable, maintenance: data.maintenance };
    for (const field of ['available', 'proliteAvailable', 'proAvailable', 'queued', 'plusQueued', 'proliteQueued', 'proQueued', 'todayConsumed']) {
      if (data[field] !== undefined && !integer(data[field])) return null;
      if (data[field] !== undefined) clean[field] = data[field];
    }
    return payload(code, clean);
  }
  if (path === '/verify-cardkey') {
    if (!record(data) || typeof data.valid !== 'boolean' || ![-1, 0, 1, 2, 3, 4].includes(data.status as number)
      || (data.productId !== undefined && !safeProduct(data.productId)) || (data.status !== -1 && !safeProduct(data.productId))) return null;
    const descriptions: Record<number, string> = { '-1': 'Не найден', 0: 'Не использован', 1: 'Привязан или заблокирован', 2: 'Использован', 3: 'В исторической очереди', 4: 'Ошибка активации' };
    return payload(0, { valid: data.valid, status: data.status, statusDesc: descriptions[data.status as number],
      message: safeJzGoogleProviderMessage(data.message, secrets) ?? descriptions[data.status as number],
      ...(data.productId !== undefined ? { productId: data.productId } : {}) });
  }
  if (path === '/cards/query' || path === '/cardkey/batch-status') {
    if (!Array.isArray(data) || data.length > 100) return null;
    const field = path === '/cards/query' ? 'key' : 'cardKey';
    const submitted = new Set(((request[path === '/cards/query' ? 'keys' : 'cardKeys'] ?? []) as string[]).map(value => value.trim().toUpperCase()));
    const seen = new Set<string>();
    const clean = [];
    for (const row of data) {
      if (!record(row) || !key(row[field], 200) || !submitted.has((row[field] as string).toUpperCase()) || seen.has((row[field] as string).toUpperCase())) return null;
      seen.add((row[field] as string).toUpperCase());
      const output: Record<string, unknown> = { [field]: row[field] };
      if (path === '/cards/query') {
        if (!text(row.state, 64) || !row.state || !/^[a-zA-Z0-9_-]+$/.test(row.state)) return null;
        output.state = row.state;
        for (const name of ['channel', 'plan_type']) {
          if (row[name] !== undefined && !safeProduct(row[name])) return null;
          if (row[name] !== undefined) output[name] = row[name];
        }
        if (row.account_id !== undefined && row.account_id !== null && row.account_id !== ''
          && (typeof row.account_id !== 'string' || !uuidPattern.test(row.account_id))) return null;
        if (row.account_id !== undefined) output.account_id = row.account_id;
        if (row.used_at !== undefined && row.used_at !== null && row.used_at !== '' && !date(row.used_at)) return null;
        if (row.used_at !== undefined) output.used_at = row.used_at;
      } else {
        if (typeof row.valid !== 'boolean' || ![-1, 0, 1, 2, 3, 4].includes(row.status as number)) return null;
        output.valid = row.valid; output.status = row.status;
        output.statusDesc = ({ '-1': 'Не найден', 0: 'Не использован', 1: 'Привязан или заблокирован', 2: 'Использован', 3: 'В исторической очереди', 4: 'Ошибка активации' } as Record<number, string>)[row.status as number];
        if (row.usedTime !== undefined && row.usedTime !== null && row.usedTime !== '') {
          if (!text(row.usedTime, 80) || !/^\d{4}-\d{2}-\d{2}T[0-9:.]+(?:Z|[+-]\d{2}:\d{2})?$/.test(row.usedTime)
            || !Number.isFinite(Date.parse(/[Z+-]\d*:?\d*$/.test(row.usedTime.slice(10)) ? row.usedTime : `${row.usedTime}Z`))) return null;
        }
        if (row.usedTime !== undefined) output.usedTime = row.usedTime;
      }
      const emailField = path === '/cards/query' ? 'email' : 'externalEmail';
      if (row[emailField] !== undefined && row[emailField] !== null && row[emailField] !== ''
        && (!text(row[emailField], 320) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(row[emailField] as string))) return null;
      if (row[emailField] !== undefined) output[emailField] = row[emailField];
      clean.push(output);
    }
    // A partial reply cannot silently turn a missing result into an unused card.
    if (seen.size !== submitted.size) return null;
    return payload(0, clean);
  }
  if (!record(data)) return null;
  if (path === '/redeem') {
    if (typeof data.success !== 'boolean') return null;
    const clean: Record<string, unknown> = { success: data.success, message: data.success ? 'Plus успешно активирован.' : 'Результат активации требует проверки.' };
    if (data.recordId !== undefined && !integer(data.recordId)) return null;
    if (data.recordId !== undefined) clean.recordId = data.recordId;
    if (data.expiresDate !== undefined && data.expiresDate !== null && data.expiresDate !== '' && !date(data.expiresDate)) return null;
    if (data.expiresDate !== undefined) clean.expiresDate = data.expiresDate;
    return payload(0, clean);
  }
  if (path === '/cardkey/recycle') return key(data.newCardKey, 200)
    && data.newCardKey.trim().toUpperCase() !== (request.cardKey as string).trim().toUpperCase() ? payload(0, { newCardKey: data.newCardKey.trim() }) : null;
  if (path === '/cardkey/cancel-queue') return data.cancelled === true ? payload(0, { cancelled: true }) : null;
  return null;
}

type Runtime = { calls: Map<string, number[]>; cooldowns: Map<string, number>; inventory?: { until: number; result: Result }; inventoryFlight?: Promise<Result>;
  detailCache: Map<string, { until: number; row: Record<string, unknown> }>; details?: { keys: Map<string, string>; waiters: { keys: string[]; resolve: (value: Result) => void; reject: (reason: unknown) => void }[]; timer: ReturnType<typeof setTimeout> } };
const runtimes = new WeakMap<typeof fetch, Map<string, Runtime>>();
function runtimeFor(options: JzGoogleOptions): Runtime {
  let byBase = runtimes.get(options.upstreamFetch);
  if (!byBase) { byBase = new Map(); runtimes.set(options.upstreamFetch, byBase); }
  let runtime = byBase.get(options.baseUrl ?? 'disabled');
  if (!runtime) { runtime = { calls: new Map(), cooldowns: new Map(), detailCache: new Map() }; byBase.set(options.baseUrl ?? 'disabled', runtime); }
  return runtime;
}
function reserve(options: JzGoogleOptions, path: string) {
  const runtime = runtimeFor(options); const now = Date.now();
  const windowMs = path === '/inventory-status' ? 30_000 : 60_000;
  const calls = (runtime.calls.get(path) ?? []).filter(time => time > now - windowMs);
  runtime.calls.set(path, calls);
  const cooldown = runtime.cooldowns.get(path) ?? 0;
  if (cooldown > now || calls.length >= limits[path]) {
    const wait = Math.max(cooldown - now, calls.length >= limits[path] ? calls[0] + windowMs - now : 0);
    throw new JzGoogleError(429, 'RATE_LIMITED', errorMessages['429'], false, String(Math.max(1, Math.ceil(wait / 1000))));
  }
  calls.push(now);
}
async function upstream(options: JzGoogleOptions, path: string, body: Record<string, unknown> = {}, mutation = false): Promise<Result> {
  if (!options.baseUrl) throw new JzGoogleError(503, 'NOT_CONFIGURED', 'Оператор сайта ещё не подключил этого поставщика.');
  reserve(options, path);
  const controller = new AbortController();
  const abort = () => controller.abort();
  options.shutdownSignal?.addEventListener('abort', abort, { once: true });
  if (options.shutdownSignal?.aborted) controller.abort();
  const timer = setTimeout(abort, mutation ? options.mutationTimeoutMs : options.timeoutMs);
  let dispatched = false;
  let traceId: string | undefined;
  try {
    if (controller.signal.aborted) throw new Error('Service shutting down');
    dispatched = true;
    const response = await options.upstreamFetch(`${options.baseUrl}${path}`, { method: path === '/inventory-status' ? 'GET' : 'POST',
      headers: { Accept: 'application/json', ...(path === '/inventory-status' ? {} : { 'Content-Type': 'application/json' }) },
      ...(path === '/inventory-status' ? {} : { body: JSON.stringify(body) }), signal: controller.signal, redirect: 'error' });
    const retryAfter = upstreamRetryAfter(response) ?? (response.status === 429 ? '60' : undefined);
    if (response.status === 429) runtimeFor(options).cooldowns.set(path, Date.now() + Number(retryAfter) * 1000);
    const trace = response.headers.get('X-Trace-Id');
    traceId = trace && /^[a-zA-Z0-9._:-]{1,128}$/.test(trace)
      && !jzGoogleRequestSecrets(body).some(secret => trace.toLowerCase().includes(secret.toLowerCase())) ? trace : undefined;
    let raw: unknown;
    try { raw = await readUpstreamJson(response, 2 * 1024 * 1024); }
    catch {
      if (response.status === 429) return { status: 429, payload: payload(429), retryAfter, traceId };
      throw new JzGoogleError(502, 'UPSTREAM_INVALID_RESPONSE', 'Поставщик вернул некорректный ответ.', mutation, retryAfter, traceId);
    }
    const clean = sanitize(path, raw, body, response.status);
    const secrets = jzGoogleRequestSecrets({ accountSession: body.accountSession });
    if (!clean || secrets.some(secret => JSON.stringify(clean).includes(secret))) {
      if (response.status === 429) return { status: 429, payload: payload(429), retryAfter, traceId };
      throw new JzGoogleError(502, 'UPSTREAM_INVALID_RESPONSE', 'Поставщик вернул некорректный ответ.', mutation, retryAfter, traceId);
    }
    return { status: response.status, payload: clean, retryAfter, traceId };
  } catch (error) {
    if (error instanceof JzGoogleError) throw error;
    throw new JzGoogleError(controller.signal.aborted ? 504 : 502, controller.signal.aborted ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_UNAVAILABLE',
      controller.signal.aborted ? 'Поставщик не ответил вовремя. Проверьте состояние операции.' : 'Не удалось получить ответ от поставщика. Проверьте состояние операции.', mutation && dispatched, undefined, traceId);
  } finally { clearTimeout(timer); options.shutdownSignal?.removeEventListener('abort', abort); }
}

/** Hash-indexed, write-ahead ledger. Sessions and original keys are never stored. Replacement keys are credentials, stored mode 0600. */
class Ledger {
  private data?: Store;
  private loading?: Promise<void>;
  private writes: Promise<void> = Promise.resolve();
  readonly active = new Set<string>();
  constructor(private readonly options: JzGoogleOptions) {}
  async ready() {
    if (!this.loading) this.loading = this.load();
    try { await this.loading; } catch { throw new JzGoogleError(503, 'STORE_UNAVAILABLE', 'Хранилище операций недоступно. Обратитесь к оператору сайта.'); }
  }
  async refresh() { await this.ready(); await this.writes; try { await this.load(); } catch { throw new JzGoogleError(503, 'STORE_UNAVAILABLE', 'Хранилище операций недоступно. Обратитесь к оператору сайта.'); } }
  private async load() {
    if (!this.options.storePath.trim()) throw new Error('Missing durable store');
    try {
      const raw = await readFile(this.options.storePath, 'utf8');
      if (Buffer.byteLength(raw) > 32 * 1024 * 1024) throw new Error('Ledger too large');
      const value: unknown = JSON.parse(raw);
      if (!record(value) || !only(value, ['version', 'salt', 'upstream', 'entries']) || value.version !== 1
        || !text(value.salt, 64) || !hashPattern.test(value.salt) || value.upstream !== this.options.baseUrl || !record(value.entries)) throw new Error('Invalid store');
      for (const [hash, entry] of Object.entries(value.entries)) {
        if (!hashPattern.test(hash) || !record(entry) || !only(entry, ['id', 'kind', 'phase', 'updatedAt', 'accountId', 'binding', 'newCardKey', 'result'])
          || !text(entry.id, 36) || !uuidPattern.test(entry.id) || !kinds.has(entry.kind as string) || !phases.has(entry.phase as string) || !date(entry.updatedAt)
          || (entry.accountId !== undefined && (typeof entry.accountId !== 'string' || !uuidPattern.test(entry.accountId)))
          || (entry.binding !== undefined && (!text(entry.binding, 64) || !hashPattern.test(entry.binding)))
          || (entry.newCardKey !== undefined && !key(entry.newCardKey, 200))
          || (entry.result !== undefined && !record(entry.result))) throw new Error('Invalid ledger entry');
        if (entry.phase === 'confirmation_required' && (entry.kind !== 'redeem' || !entry.binding || !entry.accountId)) throw new Error('Invalid confirmation');
        if (entry.newCardKey !== undefined && (entry.kind !== 'recycle' || entry.phase !== 'succeeded')) throw new Error('Invalid replacement');
      }
      this.data = value as unknown as Store;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const initial: Store = { version: 1, salt: randomBytes(32).toString('hex'), upstream: this.options.baseUrl!, entries: {} };
      await mkdir(dirname(this.options.storePath), { recursive: true, mode: 0o700 });
      let file;
      try {
        file = await open(this.options.storePath, 'wx', 0o600);
        await file.writeFile(JSON.stringify(initial)); await file.sync();
        await file.close(); file = undefined;
        const directory = await open(dirname(this.options.storePath), 'r');
        try { await directory.sync(); } finally { await directory.close(); }
        this.data = initial;
      } catch (createError) {
        if ((createError as NodeJS.ErrnoException).code !== 'EEXIST') throw createError;
        await this.load();
      } finally { await file?.close(); }
    }
  }
  hash(cardKey: string) { return digest(this.data!.salt, cardKey.trim().toUpperCase()); }
  binding(cardKey: string, session: string) { return digest(this.data!.salt, JSON.stringify([cardKey, session])); }
  current(cardKey: string) { return this.data!.entries[this.hash(cardKey)]; }
  async update(change: (data: Store) => void) {
    await this.ready();
    const action = this.writes.then(async () => {
      const storeLockPath = `${this.options.storePath}.write.lock`;
      let storeLock;
      try { storeLock = await open(storeLockPath, 'wx', 0o600); }
      catch { throw new Error('Store is being updated or requires crash recovery'); }
      try {
      await this.load();
      const draft = structuredClone(this.data!); change(draft);
      const serialized = JSON.stringify(draft);
      if (Buffer.byteLength(serialized) > 32 * 1024 * 1024) throw new Error('Ledger full');
      const path = this.options.storePath;
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const temp = `${path}.${randomUUID()}.tmp`;
      let file;
      try {
        file = await open(temp, 'wx', 0o600); await file.writeFile(serialized); await file.sync(); await file.close(); file = undefined;
        await rename(temp, path);
        const directory = await open(dirname(path), 'r');
        try { await directory.sync(); } finally { await directory.close(); }
        this.data = draft;
      } finally { await file?.close(); await unlink(temp).catch(() => {}); }
      } finally { await storeLock.close(); await unlink(storeLockPath).catch(() => {}); }
    });
    this.writes = action.catch(() => {});
    try { await action; } catch { throw new JzGoogleError(503, 'STORE_UNAVAILABLE', 'Не удалось надёжно сохранить результат. Не повторяйте операцию; обратитесь в поддержку.', true); }
  }
}
// A shared path also shares the concurrency guard across app instances in this process.
const ledgers = new Map<string, Ledger>();
function ledgerFor(options: JzGoogleOptions) {
  const id = `${resolve(options.storePath)}\n${options.baseUrl}`;
  let ledger = ledgers.get(id);
  if (!ledger) { ledger = new Ledger(options); ledgers.set(id, ledger); }
  return ledger;
}
async function enrich(options: JzGoogleOptions, cardKey: string, result: Result) {
  const ledger = ledgerFor(options); await ledger.refresh();
  const entry = ledger.current(cardKey);
  if (entry && record(result.payload.data)) result = { ...result, payload: { ...result.payload,
    data: { ...result.payload.data, operation: publicOperation(entry), ...(unresolved(entry) ? { uncertain: true } : {}) } } };
  return result;
}
async function verify(options: JzGoogleOptions, cardKey: string, withLedger = true) {
  const result = await upstream(options, '/verify-cardkey', { cardKey });
  return withLedger && result.payload.code === 0 ? enrich(options, cardKey, result) : result;
}
export async function detectJzGoogleCard(options: JzGoogleOptions, cardKey: string) {
  if (!key(cardKey)) throw new JzGoogleError(400, 'INVALID_CARD_KEY', 'Проверьте ключ активации.');
  const result = await verify(options, cardKey.trim());
  const data = result.payload.data;
  return { status: result.status, payload: result.payload,
    recognized: result.status < 300 && result.payload.code === 0 && record(data) && data.status !== -1,
    missing: (result.payload.code === 60601) || (result.status < 300 && result.payload.code === 0 && record(data) && data.status === -1),
    ...(result.retryAfter ? { retryAfter: result.retryAfter } : {}) };
}
async function inventory(options: JzGoogleOptions) {
  const runtime = runtimeFor(options);
  if (runtime.inventory && runtime.inventory.until > Date.now()) return runtime.inventory.result;
  if (!runtime.inventoryFlight) {
    runtime.inventoryFlight = upstream(options, '/inventory-status').then(result => {
      if (result.status < 300 && result.payload.code === 0) runtime.inventory = { result, until: Date.now() + 30_000 };
      return result;
    }).finally(() => { runtime.inventoryFlight = undefined; });
  }
  return runtime.inventoryFlight;
}
/** Coalesce simultaneous callers and keep details for 20 seconds to share the egress-IP quota. */
async function details(options: JzGoogleOptions, keys: string[]): Promise<Result> {
  const runtime = runtimeFor(options); const now = Date.now();
  for (const [cacheKey, entry] of runtime.detailCache) if (entry.until <= now) runtime.detailCache.delete(cacheKey);
  if (keys.every(value => runtime.detailCache.has(value.toUpperCase()))) return { status: 200,
    payload: payload(0, keys.map(value => runtime.detailCache.get(value.toUpperCase())!.row)) };
  return new Promise<Result>((resolveResult, reject) => {
    if (runtime.details && new Set([...runtime.details.keys.keys(), ...keys.map(value => value.toUpperCase())]).size > 100) {
      reject(new JzGoogleError(429, 'RATE_LIMITED', errorMessages['429'], false, '20')); return;
    }
    if (!runtime.details) {
      const pending: NonNullable<Runtime['details']> = { keys: new Map(), waiters: [], timer: setTimeout(() => {}, 0) };
      pending.timer = setTimeout(() => {
        runtime.details = undefined;
        void upstream(options, '/cards/query', { keys: [...pending.keys.values()] }).then(result => {
          if (result.status < 300 && result.payload.code === 0 && Array.isArray(result.payload.data)) {
            for (const row of result.payload.data as Record<string, unknown>[]) runtime.detailCache.set((row.key as string).toUpperCase(), { row, until: Date.now() + 20_000 });
            // Bound memory without evicting data needed by the current waiters.
            while (runtime.detailCache.size > 10_000) runtime.detailCache.delete(runtime.detailCache.keys().next().value!);
            for (const waiter of pending.waiters) waiter.resolve({ ...result, payload: payload(0, waiter.keys.map(value => runtime.detailCache.get(value.toUpperCase())!.row)) });
          } else for (const waiter of pending.waiters) waiter.resolve(result);
        }).catch(error => { for (const waiter of pending.waiters) waiter.reject(error); });
      }, 20);
      runtime.details = pending;
    }
    for (const value of keys) runtime.details.keys.set(value.toUpperCase(), value);
    runtime.details.waiters.push({ keys, resolve: resolveResult, reject });
  });
}
function clearCachedDetails(options: JzGoogleOptions, cardKey: string) { runtimeFor(options).detailCache.delete(cardKey.toUpperCase()); }
function mutationFailure(entry?: Entry): never {
  if (unresolved(entry)) throw new JzGoogleError(409, 'MUTATION_UNCERTAIN', 'Результат предыдущей операции уточняется. Проверяйте состояние; повторная отправка заблокирована.', true);
  throw new JzGoogleError(409, 'MUTATION_ALREADY_COMPLETED', 'Для этого ключа уже выполнена операция. Проверьте её результат.');
}
async function mutate(options: JzGoogleOptions, path: string, body: Record<string, unknown>): Promise<Result> {
  if (!options.baseUrl) throw new JzGoogleError(503, 'NOT_CONFIGURED', 'Оператор сайта ещё не подключил этого поставщика.');
  const cardKey = (body.cardKey as string).trim();
  const target = path === '/redeem' ? account(body.accountSession)! : null;
  const kind = (path === '/redeem' ? 'redeem' : path.split('/').at(-1)) as JzGoogleOperation['kind'];
  const ledger = ledgerFor(options); await ledger.ready();
  const hash = ledger.hash(cardKey);
  if (ledger.active.has(hash)) throw new JzGoogleError(409, 'REQUEST_IN_PROGRESS', 'Операция с этим ключом уже выполняется. Дождитесь результата.', true);
  ledger.active.add(hash);
  let operation: Entry | undefined;
  let dispatched = false;
  // Persistent exclusive card lock provides fail-closed protection between server processes.
  let lock: Awaited<ReturnType<typeof open>> | undefined;
  const lockPath = `${options.storePath}.${hash}.lock`;
  try {
    await mkdir(dirname(options.storePath), { recursive: true, mode: 0o700 });
    try { lock = await open(lockPath, 'wx', 0o600); }
    catch { throw new JzGoogleError(409, 'MUTATION_LOCKED', 'Ключ занят другой операцией или требует проверки после перезапуска. Обратитесь в поддержку.', true); }
    await ledger.refresh();
    const current = ledger.current(cardKey);
    if (unresolved(current) || (current?.phase === 'succeeded' && current.kind !== 'cancel-queue')) mutationFailure(current);
    const binding = target ? ledger.binding(cardKey, target.raw) : undefined;
    if (body.confirmOverride === true && !(current?.phase === 'confirmation_required' && current.kind === 'redeem' && current.binding === binding && current.accountId === target!.id)) {
      throw new JzGoogleError(409, 'CONFIRMATION_NOT_AUTHORIZED', 'Сначала получите предупреждение о подписке для этого же ключа и аккаунта.');
    }
    if (current?.phase === 'confirmation_required') {
      if (kind !== 'redeem' || current.binding !== binding || current.accountId !== target!.id) {
        throw new JzGoogleError(409, 'CONFIRMATION_TARGET_MISMATCH', 'Подтверждение относится к исходному ключу, аккаунту и сеансу.');
      }
      if (body.confirmOverride !== true) return { status: 200, payload: payload(60804, { success: false, requireConfirm: true }) };
    }
    const check = await verify(options, cardKey, false);
    if (check.status >= 300 || check.payload.code !== 0) return check;
    const data = check.payload.data as Record<string, unknown>;
    if (kind === 'redeem' ? data.productId !== plusProduct : !googleProducts.has(data.productId as string)) {
      throw new JzGoogleError(409, 'UNSUPPORTED_PRODUCT', kind === 'redeem' ? 'Этот раздел активирует только ключи Google Plus.' : 'Для этого действия нужен подтверждённый ключ Google.');
    }
    if (kind === 'redeem' && !(data.valid === true && data.status === 0)) throw new JzGoogleError(409, 'CARD_NOT_UNUSED', 'Ключ не является обычным неиспользованным ключом. Проверьте его состояние.');
    if (kind === 'cancel-queue' && data.status !== 3) throw new JzGoogleError(409, 'CARD_NOT_QUEUED', 'Отменить можно только подтверждённую историческую очередь со статусом 3.');
    if (kind === 'recycle' && !(data.valid === true && data.status === 0)) throw new JzGoogleError(409, 'RECYCLE_NOT_ALLOWED', 'Для замены нужен неиспользованный ключ без текущей операции.');
    operation = { id: randomUUID(), kind, phase: 'pending', updatedAt: new Date().toISOString(), ...(target ? { accountId: target.id, binding } : {}) };
    await ledger.update(store => { store.entries[hash] = operation!; });
    const upstreamBody = { cardKey, ...(target ? { accountSession: target.raw, confirmOverride: body.confirmOverride === true } : {}) };
    let result: Result;
    try { dispatched = true; result = await upstream(options, path, upstreamBody, true); }
    catch (error) {
      // Local refusals and authoritative supplier rate limits safely release this attempt.
      operation.phase = error instanceof JzGoogleError && !error.uncertain ? 'rejected' : 'uncertain';
      operation.updatedAt = new Date().toISOString();
      await ledger.update(store => { store.entries[hash] = operation!; });
      throw error;
    }
    const resultData = result.payload.data;
    const success = result.status < 300 && result.payload.code === 0 && record(resultData)
      && (kind === 'redeem' ? resultData.success === true : kind === 'recycle' ? key(resultData.newCardKey, 200) : resultData.cancelled === true);
    const confirmation = kind === 'redeem' && result.status < 300 && result.payload.code === 60804 && record(resultData) && resultData.requireConfirm === true;
    const refused = result.status === 429 || (result.status < 500 && [40000, 40001, 60601, 60602, 60701, 60802, 60803].includes(result.payload.code as number));
    operation.phase = success ? 'succeeded' : confirmation ? 'confirmation_required' : refused ? 'rejected' : 'uncertain';
    operation.updatedAt = new Date().toISOString();
    if (kind === 'recycle' && success) operation.newCardKey = (resultData as Record<string, unknown>).newCardKey as string;
    operation.result = result.payload;
    await ledger.update(store => { store.entries[hash] = operation!; });
    clearCachedDetails(options, cardKey);
    if (operation.newCardKey) clearCachedDetails(options, operation.newCardKey);
    if (unresolved(operation)) result = { ...result, payload: { ...result.payload, uncertain: true } };
    return result;
  } catch (error) {
    if (error instanceof JzGoogleError) throw error;
    throw new JzGoogleError(503, 'STORE_UNAVAILABLE', 'Не удалось безопасно выполнить операцию. Обратитесь в поддержку.', dispatched);
  } finally {
    await lock?.close().catch(() => {});
    if (lock) await unlink(lockPath).catch(() => {});
    ledger.active.delete(hash);
  }
}
function fail(res: Response, error: JzGoogleError) {
  if (error.traceId) res.setHeader('X-Trace-Id', error.traceId);
  if (error.retryAfter) res.setHeader('Retry-After', error.retryAfter);
  return res.status(error.status).json({ ...payload(error.code, null, error.message), ...(error.uncertain ? { uncertain: true } : {}) });
}
function send(res: Response, result: Result) {
  if (result.traceId) res.setHeader('X-Trace-Id', result.traceId);
  if (result.retryAfter) res.setHeader('Retry-After', result.retryAfter);
  return res.status(result.status).json(result.payload);
}
function validBody(path: string, body: unknown): body is Record<string, unknown> {
  if (!record(body)) return false;
  if (path === '/redeem') return only(body, ['cardKey', 'accountSession', 'confirmOverride']) && key(body.cardKey) && account(body.accountSession) !== null
    && (body.confirmOverride === undefined || typeof body.confirmOverride === 'boolean');
  if (path === '/cardkey/recycle' || path === '/cardkey/cancel-queue') return only(body, ['cardKey', 'confirmed']) && key(body.cardKey) && body.confirmed === true;
  if (path === '/cards/query' || path === '/cardkey/batch-status') {
    const field = path === '/cards/query' ? 'keys' : 'cardKeys';
    return only(body, [field]) && Array.isArray(body[field]) && body[field].length >= 1 && body[field].length <= 100 && body[field].every(value => key(value, 200));
  }
  return only(body, ['cardKey']) && key(body.cardKey);
}
export function registerJzGoogleRoutes(app: Express, options: JzGoogleOptions) {
  app.use(prefix, async (req: Request, res: Response) => {
    const path = req.path;
    const known = path === '/inventory-status' || Object.hasOwn(limits, path) || path === '/operations/status' || path === '/cardkey/recycle-result';
    if (!known) { fail(res, new JzGoogleError(404, 'NOT_FOUND', 'Маршрут API не найден.')); return; }
    const method = path === '/inventory-status' ? 'GET' : 'POST';
    if (req.method !== method) { res.setHeader('Allow', method); fail(res, new JzGoogleError(405, 'METHOD_NOT_ALLOWED', `Этот маршрут поддерживает только ${method}.`)); return; }
    const hasBody = Number(req.headers['content-length'] ?? 0) > 0 || req.headers['transfer-encoding'] !== undefined;
    if (Object.keys(req.query).length > 0 || (method === 'GET' ? hasBody : !req.is('application/json') || !validBody(path, req.body))) {
      fail(res, new JzGoogleError(400, 'INVALID_REQUEST', 'Проверьте правильность заполнения полей.')); return;
    }
    try {
      if (!options.baseUrl) throw new JzGoogleError(503, 'NOT_CONFIGURED', 'Оператор сайта ещё не подключил этого поставщика.');
      const body = req.body as Record<string, unknown>;
      if (path === '/inventory-status') { send(res, await inventory(options)); return; }
      if (path === '/operations/status' || path === '/cardkey/recycle-result') {
        const ledger = ledgerFor(options); await ledger.refresh(); const entry = ledger.current((body.cardKey as string).trim());
        if (path === '/operations/status') { res.json(payload(0, { operation: publicOperation(entry), uncertain: unresolved(entry) })); return; }
        if (entry?.kind === 'recycle' && entry.phase === 'succeeded' && entry.newCardKey) { res.json(payload(0, { newCardKey: entry.newCardKey })); return; }
        if (unresolved(entry)) mutationFailure(entry);
        throw new JzGoogleError(404, 'RECYCLE_RESULT_NOT_FOUND', 'Сохранённый результат замены не найден. При неопределённом результате обратитесь в поддержку.');
      }
      if (mutationPaths.has(path)) { send(res, await mutate(options, path, body)); return; }
      if (path === '/verify-cardkey') { send(res, await verify(options, (body.cardKey as string).trim())); return; }
      const field = path === '/cards/query' ? 'keys' : 'cardKeys';
      const keys = [...new Map((body[field] as string[]).map(value => [value.trim().toUpperCase(), value.trim()])).values()];
      send(res, path === '/cards/query' ? await details(options, keys) : await upstream(options, path, { [field]: keys }));
    } catch (error) {
      fail(res, error instanceof JzGoogleError ? error : new JzGoogleError(502, 'UPSTREAM_UNAVAILABLE', 'Не удалось получить ответ от поставщика.'));
    }
  });
}
