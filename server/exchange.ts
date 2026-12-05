import type { Express, Request, Response } from 'express';
import { readUpstreamJson, upstreamRetryAfter } from './upstream.js';

export interface ExchangeOptions {
  baseUrl: string | null;
  apiKey: string | null;
  upstreamFetch: typeof fetch;
  timeoutMs: number;
  mutationTimeoutMs: number;
  shutdownSignal?: AbortSignal;
}

export interface ExchangeResult {
  status: number;
  payload: Record<string, unknown>;
  retryAfter: string | null;
  replay: boolean;
}

export class ExchangeError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly uncertain = false,
    readonly retryAfter: string | null = null) { super(message); }
}

const routes: Record<string, readonly string[]> = {
  '/': ['GET'], '/announcement': ['GET'], '/recharge/verify-cdk': ['POST'],
  '/recharge/create-task': ['POST'], '/recharge/cancel-task': ['POST'], '/recharge/challenge-resolved': ['POST'],
  '/partner/tasks/batch': ['POST'], '/recharge/check-subscription': ['POST'],
  '/recharge/queue-status': ['GET'], '/recharge/queue-events': ['GET'],
  '/lookup/task': ['GET'], '/lookup/tasks': ['GET', 'POST'],
};
const mutations = new Set(['/recharge/create-task', '/recharge/cancel-task', '/recharge/challenge-resolved', '/partner/tasks/batch']);
const maxResponseBytes = 2 * 1024 * 1024;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function nonempty(value: unknown, max = 56_000): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max;
}
function only(value: Record<string, unknown>, fields: readonly string[]) {
  return Object.keys(value).every((key) => fields.includes(key));
}
function pick(value: Record<string, unknown>, fields: readonly string[]) {
  return Object.fromEntries(fields.filter((key) => Object.hasOwn(value, key)).map((key) => [key, value[key]]));
}
function optional(value: Record<string, unknown>, key: string, valid: (value: unknown) => boolean) {
  return value[key] === undefined || valid(value[key]);
}
const string = (value: unknown): value is string => typeof value === 'string';
const boolean = (value: unknown): value is boolean => typeof value === 'boolean';
const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;
const nullableString = (value: unknown) => value === null || string(value);

/** Both documented base URL forms are accepted; credentials and URL parameters are never accepted. */
export function exchangeBaseUrl(value: string | undefined): string | null {
  if (!value?.trim() || value.trim().toLowerCase() === 'disabled') return null;
  try {
    const parsed = new URL(value.trim());
    if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    const path = parsed.pathname.replace(/\/+$/, '');
    if (path !== '' && path !== '/api/v1') return null;
    return `${parsed.origin}/api/v1`;
  } catch { return null; }
}

export function validExchangeSession(value: unknown): value is string {
  if (!nonempty(value)) return false;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!record(parsed) || Object.keys(parsed).length === 0) return false;
    const email = record(parsed.user) && nonempty(parsed.user.email, 320) ? parsed.user.email
      : record(parsed.account) && nonempty(parsed.account.email, 320) ? parsed.account.email : parsed.email;
    return (nonempty(parsed.accessToken) || nonempty(parsed.access_token))
      && (nonempty(parsed.sessionToken) || nonempty(parsed.session_token)) && nonempty(email, 320);
  } catch { return false; }
}

function codeList(value: unknown): boolean {
  const values = string(value) ? [value] : Array.isArray(value) ? value : [];
  if (!values.length || !values.every((entry) => nonempty(entry, 32_768))) return false;
  const codes = (values as string[]).flatMap((entry) => entry.split(/[,;\s]+/)).filter(Boolean);
  return codes.length > 0 && codes.every((code) => code.length <= 2048) && new Set(codes.map((code) => code.toUpperCase())).size <= 100;
}

function validRequest(path: string, method: string, body: unknown, query: unknown) {
  if (!record(query)) return false;
  if (method === 'GET') {
    if (path === '/lookup/task') return only(query, ['cdk_code']) && nonempty(query.cdk_code, 2048);
    if (path === '/lookup/tasks') return only(query, ['codes']) && string(query.codes) && codeList(query.codes);
    return Object.keys(query).length === 0;
  }
  if (Object.keys(query).length > 0 || !record(body)) return false;
  if (path === '/lookup/tasks') return only(body, ['codes']) && Array.isArray(body.codes) && codeList(body.codes);
  if (path === '/recharge/check-subscription') return only(body, ['token_input']) && nonempty(body.token_input);
  if (path === '/partner/tasks/batch') return only(body, ['items']) && Array.isArray(body.items) && body.items.length >= 1 && body.items.length <= 50
    && body.items.every((item) => record(item) && only(item, ['cdk_code', 'session_json', 'ref']) && nonempty(item.cdk_code, 2048)
      && string(item.session_json) && optional(item, 'ref', string));
  if (!nonempty(body.cdk_code, 2048)) return false;
  if (path === '/recharge/create-task') return only(body, ['cdk_code', 'session_json']) && validExchangeSession(body.session_json);
  if (path === '/recharge/challenge-resolved') return only(body, ['cdk_code', 'task_id']) && nonempty(body.task_id, 128);
  return only(body, ['cdk_code']);
}

function task(value: unknown): Record<string, unknown> | null {
  if (!record(value) || !nonempty(value.task_id, 128) || !nonempty(value.cdk_code, 2048) || !string(value.plan_type)
    || !string(value.account_email) || !nonempty(value.task_status, 128) || !string(value.created_at) || !string(value.updated_at)
    || !optional(value, 'completed_at', string) || !optional(value, 'failure_reason', string)) return null;
  const clean = pick(value, ['task_id', 'cdk_code', 'plan_type', 'account_email', 'task_status', 'created_at', 'updated_at', 'completed_at', 'failure_reason']);
  if (value.challenge !== undefined && value.challenge !== null && value.task_status === 'submitted') {
    const challenge = value.challenge;
    if (!record(challenge) || challenge.type !== 'stripe' || !nonempty(challenge.client_secret, 512)
      || !/^pi_[A-Za-z0-9]+_secret_[A-Za-z0-9]+$/.test(challenge.client_secret)
      || !nonempty(challenge.publishable_key, 256) || !/^pk_(?:live|test)_[A-Za-z0-9]+$/.test(challenge.publishable_key)) return null;
    clean.challenge = pick(challenge, ['type', 'client_secret', 'publishable_key']);
  }
  return clean;
}

function queue(value: unknown): Record<string, unknown> | null {
  return record(value) && value.status === 'ok' && count(value.pending_count) && string(value.at)
    ? pick(value, ['status', 'pending_count', 'at']) : null;
}

function sanitize(path: string, value: unknown, status: number): Record<string, unknown> | null {
  if (!record(value)) return null;
  if (string(value.error)) {
    if (!nonempty(value.error, 8192) || !optional(value, 'code', (field) => nonempty(field, 128))
      || !optional(value, 'valid', boolean) || !optional(value, 'ok', boolean) || !optional(value, 'pending', boolean)
      || !optional(value, 'cancellable', boolean) || !optional(value, 'task_id', (field) => nonempty(field, 128))
      || !optional(value, 'status', string) || !optional(value, 'retry_after', count)) return null;
    if (status < 300 && !((path === '/recharge/verify-cdk' && value.valid === false)
      || (path === '/recharge/check-subscription' && value.ok === false))) return null;
    return pick(value, ['error', 'code', 'valid', 'ok', 'pending', 'cancellable', 'task_id', 'status', 'retry_after']);
  }
  if (status >= 300) return null;
  switch (path) {
    case '/': return value.status === 'ok' && string(value.message) ? pick(value, ['status', 'message']) : null;
    case '/announcement': return boolean(value.enabled) && string(value.content) && string(value.updated_at)
      ? pick(value, ['enabled', 'content', 'updated_at']) : null;
    case '/recharge/verify-cdk': return value.valid === true && string(value.plan_type) && optional(value, 'country', (field) => string(field) && /^[A-Z]{2}$/i.test(field))
      && optional(value, 'refresh_remaining', count) ? pick(value, ['valid', 'plan_type', 'country', 'refresh_remaining']) : null;
    case '/recharge/create-task': return nonempty(value.task_id, 128) && nonempty(value.status, 128) && string(value.message)
      ? pick(value, ['task_id', 'status', 'message']) : null;
    case '/recharge/cancel-task': return value.ok === true && string(value.message) && string(value.plan_type)
      ? pick(value, ['ok', 'message', 'plan_type']) : null;
    case '/recharge/challenge-resolved': return value.status === 'resolved' ? { status: 'resolved' } : null;
    case '/recharge/queue-status': return queue(value);
    case '/lookup/task': return task(value);
    case '/lookup/tasks': {
      if (!Array.isArray(value.tasks) || value.tasks.length > 100) return null;
      const tasks = value.tasks.map(task);
      return tasks.every(Boolean) ? { tasks } : null;
    }
    case '/recharge/check-subscription': {
      const summary = value.summary;
      if (value.ok !== true || !record(summary) || !string(summary.account_email) || !string(summary.plan_type)
        || !string(summary.subscription_plan) || !boolean(summary.has_active_subscription)
        || !['expires_at', 'renews_at', 'cancels_at'].every((key) => nullableString(summary[key]))
        || !['billing_currency', 'billing_period', 'purchase_origin_platform'].every((key) => string(summary[key]))
        || !boolean(summary.will_renew) || !boolean(summary.subscription_cancelled_detected)) return null;
      return { ok: true, summary: pick(summary, ['account_email', 'plan_type', 'subscription_plan', 'has_active_subscription',
        'expires_at', 'renews_at', 'cancels_at', 'billing_currency', 'billing_period', 'purchase_origin_platform', 'will_renew', 'subscription_cancelled_detected']) };
    }
    case '/partner/tasks/batch': {
      if (!nonempty(value.batch_id, 128) || !count(value.accepted) || !count(value.rejected) || !count(value.conflict)
        || !Array.isArray(value.results) || value.results.length < 1 || value.results.length > 50) return null;
      const results: Record<string, unknown>[] = [];
      for (const entry of value.results) {
        if (!record(entry) || entry.index !== results.length || !nonempty(entry.cdk_code, 2048)
          || !['accepted', 'rejected', 'conflict'].includes(entry.status as string) || !optional(entry, 'ref', string)
          || !optional(entry, 'task_id', (field) => nonempty(field, 128)) || !optional(entry, 'task_status', (field) => nonempty(field, 128))) return null;
        if (entry.status === 'accepted' ? !nonempty(entry.task_id, 128) : !nonempty(entry.code, 128) || !string(entry.error)) return null;
        results.push(pick(entry, ['index', 'ref', 'cdk_code', 'status', 'task_id', 'task_status', 'code', 'error']));
      }
      if (['accepted', 'rejected', 'conflict'].some((category) => value[category] !== results.filter((entry) => entry.status === category).length)) return null;
      return { ...pick(value, ['batch_id', 'accepted', 'rejected', 'conflict']), results };
    }
    default: return null;
  }
}

function headers(options: ExchangeOptions, sse = false) {
  return { Accept: sse ? 'text/event-stream' : 'application/json',
    ...(!sse ? { 'Content-Type': 'application/json' } : {}), ...(options.apiKey ? { 'X-API-Key': options.apiKey } : {}) };
}

function responseIdentityMatches(path: string, value: Record<string, unknown>, body: unknown, query?: Record<string, string>) {
  const identity = (code: unknown) => typeof code === 'string' ? code.trim().toUpperCase() : '';
  if (path === '/lookup/task') return identity(value.cdk_code) === identity(query?.cdk_code);
  if (path === '/lookup/tasks') {
    const requested = query?.codes ?? (record(body) ? body.codes : []);
    const entries = typeof requested === 'string' ? [requested] : Array.isArray(requested) ? requested : [];
    const codes = new Set(entries.flatMap(entry => typeof entry === 'string' ? entry.split(/[,;\s]+/) : []).filter(Boolean).map(identity));
    const returned = Array.isArray(value.tasks) ? value.tasks.map(entry => record(entry) ? identity(entry.cdk_code) : '') : [];
    return returned.every(code => codes.has(code)) && new Set(returned).size === returned.length;
  }
  if (path === '/partner/tasks/batch' && record(body) && Array.isArray(body.items) && Array.isArray(value.results)) {
    const items = body.items;
    return value.results.every((entry, index) => record(entry) && record(items[index])
      && identity(entry.cdk_code) === identity(items[index].cdk_code));
  }
  return true;
}

export async function exchangeRequest(options: ExchangeOptions, path: string, method: string, body?: unknown,
  query?: Record<string, string>, idempotencyKey?: string): Promise<ExchangeResult> {
  if (!options.baseUrl) throw new ExchangeError(503, 'NOT_CONFIGURED', 'Оператор сайта ещё не подключил этого поставщика.');
  const mutation = mutations.has(path);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), mutation ? options.mutationTimeoutMs : options.timeoutMs);
  try {
    const url = new URL(`${options.baseUrl}${path === '/' ? '' : path}`);
    for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, value);
    const response = await options.upstreamFetch(url.toString(), { method, headers: { ...headers(options),
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}) },
      ...(method === 'POST' ? { body: JSON.stringify(body) } : {}), signal: controller.signal, redirect: 'error' });
    let payload: unknown;
    try { payload = await readUpstreamJson(response, maxResponseBytes); }
    catch (error) {
      if (controller.signal.aborted) throw error;
      throw new ExchangeError(502, 'UPSTREAM_INVALID_RESPONSE', 'Сервис вернул некорректный ответ.', mutation, upstreamRetryAfter(response));
    }
    const clean = sanitize(path, payload, response.status);
    if (!clean || (response.ok && !responseIdentityMatches(path, clean, body, query))
      || (path === '/partner/tasks/batch' && response.ok && (!record(body) || !Array.isArray(body.items)
      || !Array.isArray(clean.results) || clean.results.length !== body.items.length))) {
      throw new ExchangeError(502, 'UPSTREAM_INVALID_RESPONSE', 'Сервис вернул некорректный ответ.', mutation, upstreamRetryAfter(response));
    }
    return { status: response.status, payload: clean, retryAfter: upstreamRetryAfter(response), replay: response.headers.get('Idempotent-Replay') === 'true' };
  } catch (error) {
    if (error instanceof ExchangeError) throw error;
    throw new ExchangeError(controller.signal.aborted ? 504 : 502, controller.signal.aborted ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_UNAVAILABLE',
      controller.signal.aborted ? 'Сервис не ответил вовремя.' : 'Не удалось получить ответ от сервиса.', mutation);
  } finally { clearTimeout(timer); }
}

/** Discovery performs read-only operations, including lookup for used/closed keys with existing tasks. */
export async function detectExchangeCard(options: ExchangeOptions, cdk: string) {
  // Verification and optional task lookup share one budget, so sequential reads cannot outlive the browser's resolver.
  const deadline = performance.now() + options.timeoutMs;
  const lookupTask = (maxWaitMs = options.timeoutMs) => {
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new ExchangeError(504, 'UPSTREAM_TIMEOUT', 'Сервис не ответил вовремя.');
    return exchangeRequest({ ...options, timeoutMs: Math.min(remaining, maxWaitMs) }, '/lookup/task', 'GET', undefined, { cdk_code: cdk });
  };
  const verification = await exchangeRequest(options, '/recharge/verify-cdk', 'POST', { cdk_code: cdk });
  if (verification.status < 300 && verification.payload.valid === true) return { recognized: true, missing: false, result: verification };
  if (verification.status < 300 && verification.payload.valid === false && verification.payload.error === 'CDK不存在' && !verification.payload.code) {
    return { recognized: false, missing: true, result: verification };
  }
  if (verification.status < 300 && verification.payload.valid === false && verification.payload.pending === true) {
    // pending positively establishes ownership; failure to enrich the plan must not lose that evidence.
    try {
      const lookup = await lookupTask(5_000);
      if (lookup.status < 300) verification.payload = { ...verification.payload, plan_type: lookup.payload.plan_type, task: lookup.payload };
    } catch { /* The next explicit task lookup can retry; no mutations occur during discovery. */ }
    return { recognized: true, missing: false, result: verification };
  }
  if (verification.status < 300 && verification.payload.valid === false) {
    const lookup = await lookupTask();
    if (lookup.status < 300) {
      verification.payload = { ...verification.payload, plan_type: lookup.payload.plan_type, task: lookup.payload };
      return { recognized: true, missing: false, result: verification };
    }
    if (lookup.status !== 404) throw new ExchangeError(lookup.status, String(lookup.payload.code ?? 'PROVIDER_CHECK_FAILED'), String(lookup.payload.error), false, lookup.retryAfter);
  }
  return { recognized: false, missing: false, result: verification };
}

function fail(res: Response, error: ExchangeError) {
  if (error.retryAfter) res.setHeader('Retry-After', error.retryAfter);
  return res.status(error.status).json({ code: error.code, error: error.message, ...(error.uncertain ? { uncertain: true } : {}) });
}

async function streamQueue(req: Request, res: Response, options: ExchangeOptions) {
  const controller = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timeout = setTimeout(() => controller.abort(), options.timeoutMs);
  const lifetime = setTimeout(() => controller.abort(), 15 * 60_000);
  const disconnect = () => controller.abort();
  res.once('close', disconnect);
  options.shutdownSignal?.addEventListener('abort', disconnect, { once: true });
  if (options.shutdownSignal?.aborted) controller.abort();
  try {
    const response = await options.upstreamFetch(`${options.baseUrl}/recharge/queue-events`, { headers: headers(options, true), signal: controller.signal, redirect: 'error' });
    if (!response.ok) {
      const value: unknown = await readUpstreamJson(response, maxResponseBytes);
      const clean = record(value) && nonempty(value.error, 8192) ? value : null;
      throw new ExchangeError(response.status, clean && nonempty(clean.code, 128) ? clean.code : 'UPSTREAM_HTTP_ERROR',
        clean ? String(clean.error) : 'Очередь временно недоступна.', false, upstreamRetryAfter(response));
    }
    if (!response.body || !response.headers.get('Content-Type')?.includes('text/event-stream')) {
      throw new ExchangeError(502, 'UPSTREAM_INVALID_RESPONSE', 'Сервис вернул некорректный поток очереди.');
    }
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
    res.write('retry: 10000\n\n');
    reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let skipLineFeed = false;
    while (!controller.signal.aborted) {
      clearTimeout(timeout);
      timeout = setTimeout(() => controller.abort(), 60_000);
      const chunk = await reader.read();
      if (chunk.done) break;
      // CR, LF and CRLF are line endings, including CRLF split between chunks.
      let normalized = '';
      for (const character of decoder.decode(chunk.value, { stream: true })) {
        if (skipLineFeed && character === '\n') { skipLineFeed = false; continue; }
        skipLineFeed = character === '\r';
        normalized += skipLineFeed ? '\n' : character;
      }
      buffer += normalized;
      let delimiter: number;
      while ((delimiter = buffer.indexOf('\n\n')) >= 0) {
        if (delimiter > 65_536) throw new Error('event too large');
        const frame = buffer.slice(0, delimiter);
        buffer = buffer.slice(delimiter + 2);
        const lines = frame.split('\n');
        let event = '';
        const dataLines: string[] = [];
        for (const line of lines) {
          if (line.startsWith(':')) continue;
          const colon = line.indexOf(':');
          const field = colon < 0 ? line : line.slice(0, colon);
          let value = colon < 0 ? '' : line.slice(colon + 1);
          if (value.startsWith(' ')) value = value.slice(1);
          if (field === 'event') event = value;
          else if (field === 'data') dataLines.push(value);
        }
        const data = dataLines.join('\n');
        let output = ': keepalive\n\n';
        if (data && (event === 'queue_status' || event === 'ping')) {
          let parsed: unknown;
          try { parsed = JSON.parse(data); } catch { continue; }
          const clean = event === 'queue_status' ? queue(parsed) : record(parsed) && string(parsed.at) ? { at: parsed.at } : null;
          if (!clean) continue;
          output = `event: ${event}\ndata: ${JSON.stringify(clean)}\n\n`;
        }
        if (!res.write(output)) await new Promise<void>((resolve) => {
          const done = () => { res.off('drain', done); res.off('close', done); controller.signal.removeEventListener('abort', done); resolve(); };
          res.once('drain', done); res.once('close', done);
          controller.signal.addEventListener('abort', done, { once: true });
          if (controller.signal.aborted) done();
        });
        if (controller.signal.aborted) break;
      }
      if (buffer.length > 65_536) throw new Error('event too large');
    }
  } catch (error) {
    if (!res.headersSent && !res.destroyed) fail(res, error instanceof ExchangeError ? error
      : new ExchangeError(controller.signal.aborted ? 504 : 502, controller.signal.aborted ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_UNAVAILABLE', 'Не удалось подключиться к очереди.'));
  } finally {
    clearTimeout(timeout); clearTimeout(lifetime);
    res.off('close', disconnect); controller.abort();
    options.shutdownSignal?.removeEventListener('abort', disconnect);
    await reader?.cancel().catch(() => {});
    if (!res.writableEnded) res.end();
  }
}

export function registerExchangeRoutes(app: Express, options: ExchangeOptions) {
  let activeStreams = 0;
  app.use('/api/providers/exchange', async (req, res) => {
    const path = req.path;
    const methods = routes[path];
    if (!methods) { fail(res, new ExchangeError(404, 'NOT_FOUND', 'Маршрут API не найден.')); return; }
    if (!methods.includes(req.method)) {
      res.setHeader('Allow', methods.join(', ')); fail(res, new ExchangeError(405, 'METHOD_NOT_ALLOWED', 'Метод запроса не поддерживается.')); return;
    }
    const bodyPresent = Number(req.headers['content-length'] ?? 0) > 0 || req.headers['transfer-encoding'] !== undefined;
    if ((req.method === 'POST' && bodyPresent && !req.is('application/json')) || !validRequest(path, req.method, req.body ?? {}, req.query)) {
      fail(res, new ExchangeError(400, 'invalid_request', 'Проверьте поля запроса. Для активации нужен полный Session JSON с accessToken, sessionToken и email.')); return;
    }
    if (!options.baseUrl) { fail(res, new ExchangeError(503, 'NOT_CONFIGURED', 'Оператор сайта ещё не подключил этого поставщика.')); return; }
    if (path === '/partner/tasks/batch' && !options.apiKey) {
      fail(res, new ExchangeError(503, 'BATCH_NOT_CONFIGURED', 'Для пакетной активации оператору необходимо настроить API Key поставщика.')); return;
    }
    if (path === '/recharge/queue-events') {
      if (activeStreams >= 40) { fail(res, new ExchangeError(429, 'rate_limited', 'Слишком много подключений к очереди. Используйте обычное обновление.', false, '10')); return; }
      activeStreams += 1;
      try { await streamQueue(req, res, options); } finally { activeStreams -= 1; }
      return;
    }
    const idempotencyKey = path === '/partner/tasks/batch' ? req.get('Idempotency-Key') : undefined;
    if (idempotencyKey !== undefined && !/^[A-Za-z0-9._:-]{1,128}$/.test(idempotencyKey)) {
      fail(res, new ExchangeError(400, 'invalid_request', 'Некорректный Idempotency-Key.')); return;
    }
    try {
      const result = await exchangeRequest(options, path, req.method, req.body,
        req.method === 'GET' ? req.query as Record<string, string> : undefined, idempotencyKey);
      if (result.retryAfter) res.setHeader('Retry-After', result.retryAfter);
      if (result.replay) res.setHeader('Idempotent-Replay', 'true');
      res.status(result.status).json(result.payload);
    } catch (error) { fail(res, error instanceof ExchangeError ? error : new ExchangeError(502, 'UPSTREAM_UNAVAILABLE', 'Не удалось получить ответ от сервиса.')); }
  });
}
