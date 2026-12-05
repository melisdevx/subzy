import type { PartnerClient } from './partnerClient.js';
import { partnerCode } from './partner.js';
import type { Express, Request, Response } from 'express';
import { detectExchangeCard, ExchangeError, type ExchangeOptions } from './exchange.js';
import { cloud0301Configured, detectCloud0301Card, Cloud0301Error, type Cloud0301Options } from './cloud0301.js';
import { detectJzGoogleCard, JzGoogleError, type JzGoogleOptions } from './jzGoogle.js';
import { readUpstreamJson, upstreamRequestId, upstreamRetryAfter } from './upstream.js';

const uuidPattern = /^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;
const apps = new Set(['gpt', 'claude', 'claude_s', 'grok']);
const products = new Set(['gptgo', 'gptplus', 'gpt5x', 'gpt20x', 'claudepro', 'claude5x', 'claude20x', 'supergrok', 'gptgogoogle', 'gptplusgoogle']);
const statuses = new Set([0, -1, 1, -9, -999, -1000, -1001, -1002]);
const redeemPaths = new Set(['check', 'activate', 'service_status', 'claude_refresh', 'refresh-subscription']);
const mutationPaths = new Set(['activate', 'claude_refresh']);

interface ProviderOptions {
  rainbowBaseUrl: string | null;
  redeemgptBaseUrl: string | null;
  clientVersion: string | null;
  upstreamFetch: typeof fetch;
  timeoutMs: number;
  mutationTimeoutMs: number;
  validRainbowCheck: (data: unknown) => boolean;
  exchange: ExchangeOptions;
  cloud0301: Cloud0301Options;
  partner?: PartnerClient;
  jzGoogle: JzGoogleOptions;
}

interface UpstreamResult {
  status: number;
  payload: Record<string, unknown>;
  requestId: string | null;
  recognized?: boolean;
  missing?: boolean;
  retryAfter?: string | null;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonempty(value: unknown, maxLength = 56_000): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength;
}

function uuid(value: unknown): value is string {
  return typeof value === 'string' && uuidPattern.test(value.trim());
}

export function providerBaseUrl(value: string | undefined): string | null {
  if (!value?.trim() || value.trim().toLowerCase() === 'disabled') return null;
  try {
    const url = new URL(value.trim());
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
    return url.href.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

function hasOnly(body: Record<string, unknown>, fields: string[]) {
  return Object.keys(body).every((key) => fields.includes(key));
}

function session(value: unknown) {
  return nonempty(value) || (record(value) && Object.keys(value).length > 0);
}

function uid(value: unknown) {
  if (uuid(value)) return true;
  if (!nonempty(value, 16_384)) return false;
  try {
    const parsed: unknown = JSON.parse(value);
    return record(parsed) && record(parsed.session) && uuid(parsed.session.userId);
  } catch {
    return false;
  }
}

function validRedeemBody(path: string, body: unknown): body is Record<string, unknown> {
  if (!record(body)) return false;
  if (path === 'service_status') return hasOnly(body, ['product']) && typeof body.product === 'string' && products.has(body.product.toLowerCase());
  if (path === 'refresh-subscription') return hasOnly(body, ['session_info']) && session(body.session_info);
  if (!nonempty(body.cdkey, 2048)) return false;
  if (path === 'check') return hasOnly(body, ['cdkey']);
  if (path === 'claude_refresh') return hasOnly(body, ['cdkey', 'session_info']) && nonempty(body.session_info, 2000)
    && /^(?:sessionKey=)?sk-ant-sid/.test(body.session_info.trim());
  if (path !== 'activate' || !hasOnly(body, ['cdkey', 'session_info', 'uid', 'force'])) return false;
  const hasSession = session(body.session_info);
  const emptySession = body.session_info === undefined || body.session_info === null || (typeof body.session_info === 'string' && body.session_info.trim() === '');
  if (!hasSession && !emptySession) return false;
  if (!hasSession && !uid(body.uid)) return false;
  if (hasSession && body.uid !== undefined && !nonempty(body.uid, 16_384)) return false;
  return body.force === undefined || (hasSession && [0, 1, '0', '1'].includes(body.force as string | number));
}

function validRedeemCard(data: unknown): data is Record<string, unknown> {
  return record(data) && nonempty(data.cdkey, 2048) && typeof data.gift_name === 'string'
    && typeof data.service_product === 'string' && typeof data.app === 'string' && apps.has(data.app)
    && statuses.has(data.use_status as number) && typeof data.status_code === 'string' && typeof data.status_hint === 'string'
    && typeof data.account === 'string' && typeof data.completed_at === 'string'
    && typeof data.in_cooldown === 'boolean' && Number.isInteger(data.cooldown_remaining) && (data.cooldown_remaining as number) >= 0;
}

function validRedeemData(path: string, data: unknown) {
  if (!record(data)) return false;
  if (path === 'check') return validRedeemCard(data);
  if (path === 'service_status') return typeof data.product === 'string' && ['normal', 'unstable', 'abnormal', 'unknown'].includes(data.level as string);
  if (path === 'activate') return nonempty(data.cdkey, 2048) && typeof data.gift_name === 'string'
    && typeof data.app === 'string' && apps.has(data.app) && data.use_status === 1
    && typeof data.account === 'string' && typeof data.completed_at === 'string';
  if (path === 'claude_refresh') return nonempty(data.cdkey, 2048) || data.status_code === 'rebind.remedy_result';
  if (path === 'refresh-subscription') {
    const result = data.verify_result;
    return typeof data.user_id === 'string' && Array.isArray(result) && result.length === 2 && typeof result[0] === 'boolean'
      && (result[0] ? Array.isArray(result[1]) && result[1].length === 3 && result[1].every((value: unknown) => typeof value === 'string') : typeof result[1] === 'string');
  }
  return false;
}

function validOptionalRedeemFields(data: Record<string, unknown>) {
  const strings = ['cdkey', 'gift_name', 'service_product', 'app', 'status_code', 'status_hint', 'account', 'completed_at',
    'uid', 'created_at', 'eligible_at', 'note', 'submitted_uid', 'redeemed_uid', 'user_id', 'product', 'level'];
  if (strings.some((key) => data[key] !== undefined && typeof data[key] !== 'string')) return false;
  if (['in_cooldown', 'replayed', 'uid_mismatch'].some((key) => data[key] !== undefined && typeof data[key] !== 'boolean')) return false;
  if (['cooldown_remaining', 'minimum_age_days'].some((key) => data[key] !== undefined
    && (!Number.isSafeInteger(data[key]) || (data[key] as number) < 0))) return false;
  if (['retry_after', 'replayed_at'].some((key) => data[key] !== undefined
    && (typeof data[key] !== 'number' || !Number.isFinite(data[key]) || (data[key] as number) < 0))) return false;
  if (data.use_status !== undefined && !statuses.has(data.use_status as number)) return false;
  if (data.account_info !== undefined && (!record(data.account_info) || typeof data.account_info.uid !== 'string'
    || typeof data.account_info.created_at !== 'string')) return false;
  if (data.verify_result !== undefined) {
    const result = data.verify_result;
    if (!Array.isArray(result) || result.length !== 2 || typeof result[0] !== 'boolean'
      || (result[0] ? !Array.isArray(result[1]) || result[1].length !== 3 || !result[1].every((value: unknown) => typeof value === 'string')
        : typeof result[1] !== 'string')) return false;
  }
  return true;
}

function pick(value: Record<string, unknown>, fields: readonly string[]) {
  return Object.fromEntries(fields.filter((key) => Object.hasOwn(value, key)).map((key) => [key, value[key]]));
}

function publicRedeemPayload(payload: Record<string, unknown>) {
  let data = payload.data;
  if (record(data)) {
    data = pick(data, ['cdkey', 'gift_name', 'service_product', 'app', 'use_status', 'status_code', 'status_hint', 'account',
      'completed_at', 'in_cooldown', 'cooldown_remaining', 'uid', 'created_at', 'minimum_age_days', 'eligible_at',
      'retry_after', 'replayed', 'replayed_at', 'note', 'uid_mismatch', 'submitted_uid', 'redeemed_uid', 'verify_result', 'user_id', 'product', 'level', 'account_info']);
    if (record(data) && record(data.account_info)) data.account_info = pick(data.account_info, ['uid', 'created_at']);
  }
  return { ...pick(payload, ['success', 'code', 'msg']), data };
}

function validRedeemEnvelope(path: string, payload: unknown): payload is Record<string, unknown> {
  if (!record(payload) || typeof payload.success !== 'boolean' || typeof payload.msg !== 'string'
    || !Object.hasOwn(payload, 'data') || (payload.code !== undefined && !nonempty(payload.code, 128))) return false;
  if (record(payload.data) && payload.data.status_code !== undefined && (typeof payload.data.status_code !== 'string'
    || (payload.code !== undefined && payload.code !== payload.data.status_code))) return false;
  if (record(payload.data) && !validOptionalRedeemFields(payload.data)) return false;
  return payload.success ? validRedeemData(path, payload.data) : record(payload.data) || typeof payload.data === 'string' || payload.data === null;
}

class ProviderError extends Error {
  constructor(readonly status: number, readonly code: number | string, message: string, readonly uncertain = false,
    readonly retryAfter: string | null = null) {
    super(message);
  }
}

function fail(res: Response, error: ProviderError, redeem = false) {
  if (error.retryAfter) res.setHeader('Retry-After', error.retryAfter);
  return res.status(error.status).json({ ...(redeem ? { success: false } : {}), code: error.code, msg: error.message, data: null,
    ...(error.uncertain ? { uncertain: true } : {}) });
}

function validateRequest(req: Request, res: Response, valid: (body: unknown) => boolean, redeem = false) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    fail(res, new ProviderError(405, 90007, 'Этот маршрут поддерживает только POST.'), redeem);
    return false;
  }
  const hasBody = Number(req.headers['content-length'] ?? 0) > 0 || req.headers['transfer-encoding'] !== undefined;
  if (Object.keys(req.query).length > 0 || (hasBody && !req.is('application/json')) || !valid(req.body ?? {})) {
    fail(res, new ProviderError(400, 90004, 'Проверьте правильность заполнения полей.'), redeem);
    return false;
  }
  return true;
}

async function upstream(options: ProviderOptions, baseUrl: string, path: string, body: object, redeem: boolean): Promise<UpstreamResult> {
  const controller = new AbortController();
  const operation = path.split('/').at(-1)!;
  const mutation = redeem && mutationPaths.has(operation);
  const timer = setTimeout(() => controller.abort(), mutation ? options.mutationTimeoutMs : options.timeoutMs);
  try {
    const headers: Record<string, string> = { Accept: 'application/json' };
    const url = new URL(`${baseUrl}${path}`);
    const serviceStatus = redeem && operation === 'service_status';
    if (serviceStatus) url.searchParams.set('product', (body as { product: string }).product);
    else headers['Content-Type'] = 'application/json';
    if (!redeem && options.clientVersion) headers['X-Client-Version'] = options.clientVersion;
    const response = await options.upstreamFetch(url.toString(), {
      method: serviceStatus ? 'GET' : 'POST', headers,
      ...(serviceStatus ? {} : { body: JSON.stringify(body) }), signal: controller.signal, redirect: 'error',
    });
    const requestId = upstreamRequestId(response);
    const retryAfter = upstreamRetryAfter(response);
    let payload: unknown;
    try {
      payload = await readUpstreamJson(response);
    } catch (error) {
      if (controller.signal.aborted) throw error;
      throw new ProviderError(response.ok ? 502 : response.status, 'UPSTREAM_INVALID_RESPONSE', 'Сервис вернул некорректный ответ.', mutation, retryAfter);
    }
    if (!response.ok && record(payload) && typeof payload.detail === 'string') {
      throw new ProviderError(response.status, 'UPSTREAM_HTTP_ERROR', 'Сервис временно отклонил запрос. Попробуйте проверить состояние операции.', mutation, retryAfter);
    }
    const valid = redeem ? validRedeemEnvelope(operation, payload) : record(payload) && Number.isInteger(payload.code)
      && typeof payload.msg === 'string' && Object.hasOwn(payload, 'data') && (payload.code !== 0 || options.validRainbowCheck(payload.data));
    const wrongIdentity = redeem && record(payload) && record(payload.data) && typeof payload.data.cdkey === 'string'
      && typeof (body as Record<string, unknown>).cdkey === 'string'
      && payload.data.cdkey.trim() !== ((body as Record<string, unknown>).cdkey as string).trim();
    if (!valid || !record(payload) || wrongIdentity || (!response.ok && (redeem ? payload.success === true : payload.code === 0))) {
      throw new ProviderError(502, 'UPSTREAM_INVALID_RESPONSE', 'Сервис вернул некорректный ответ.', mutation, retryAfter);
    }
    const cleanPayload = redeem ? publicRedeemPayload(payload) : { code: payload.code, msg: payload.msg,
      data: record(payload.data) ? pick(payload.data, ['status_text', 'available', 'plan', 'task_id']) : payload.data };
    return { status: response.status, payload: cleanPayload, requestId, retryAfter };
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    throw new ProviderError(controller.signal.aborted ? 504 : 502, controller.signal.aborted ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_UNAVAILABLE',
      controller.signal.aborted ? 'Сервис не ответил вовремя.' : 'Не удалось получить ответ от сервиса.', mutation);
  } finally {
    clearTimeout(timer);
  }
}

async function detectPartnerCard(partner: PartnerClient, code: string, timeoutMs: number): Promise<UpstreamResult> {
  const body = { code };
  const deadline = performance.now() + timeoutMs;
  const { status, payload, retryAfter } = await partner.call('/cdk/preview', { body, timeout: Math.min(timeoutMs, 20_000) });
  const hasPlan = payload.product === 'gpt' && typeof payload.plan === 'string' && payload.plan.trim().length > 0;
  const positive = status === 200 && typeof payload.available === 'boolean' && hasPlan;
  const unavailable = (status === 409 && payload.error === 'code_unavailable')
    || (status === 200 && payload.available === false);
  let previous;
  if (!positive && (unavailable || status === 404)) {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining < 1) throw new ProviderError(504, 'UPSTREAM_TIMEOUT', 'Партнёр ChatGPT не ответил вовремя.');
    previous = await partner.call('/activations/by-code', { body, timeout: Math.min(remaining, 20_000) });
  }

  const previousFound = previous?.status === 200 && typeof previous.payload.id === 'string' && /^[0-9a-f]{32}$/.test(previous.payload.id);
  const recognized = positive || previousFound;
  const previousMissing = previous?.status === 404 && previous.payload.error === 'not_found';
  const missing = previousMissing && status === 404 && payload.error === 'not_found';
  const codeUnavailable = previousMissing && unavailable;
  const diagnosticStatus = previous && !previousMissing ? previous.status : status;
  const message = codeUnavailable
    ? 'Подключённый ChatGPT Partner сообщил, что ключ недоступен. Попросите продавца проверить, что CDK доступен для этого сайта.'
    : diagnosticStatus === 401 || diagnosticStatus === 403
      ? 'Партнёр ChatGPT отклонил доступ. Обратитесь в поддержку для проверки реквизитов и IP сервера.'
      : diagnosticStatus === 429 ? 'Партнёр ChatGPT временно ограничил проверки ключей. Повторите после паузы.'
      : diagnosticStatus === 503 ? 'Партнёр ChatGPT временно недоступен. Повторите после паузы.'
      : diagnosticStatus === 422 && payload.error === 'unsupported_subscription'
        ? 'Этот тариф недоступен для активации через партнёра ChatGPT.'
        : 'Не удалось проверить ключ у партнёра ChatGPT.';

  return {
    status: recognized ? 200 : codeUnavailable ? 409 : missing ? 404 : diagnosticStatus < 400 || diagnosticStatus === 404 ? 502 : diagnosticStatus,
    payload: {
      code: recognized ? 0 : missing ? 10002 : codeUnavailable ? 'PARTNER_CODE_UNAVAILABLE' : 'PARTNER_CHECK_FAILED',
      msg: message,
      data: { available: positive && payload.available === true, ...(hasPlan ? { product: 'gpt', plan: payload.plan } : {}) },
    },
    requestId: null, recognized, missing, retryAfter: previous?.retryAfter ?? retryAfter,
  };
}

export function registerProviderRoutes(app: Express, options: ProviderOptions) {
  app.all('/api/card/resolve', async (req, res) => {
    const validResolve = (body: unknown) => record(body) && hasOnly(body, ['card_key', 'vendor'])
      && (nonempty(body.card_key, 2048) || (options.partner?.configured === true && partnerCode(body.card_key))) && (body.vendor === undefined || (typeof body.vendor === 'string' && ['claude', 'chatgpt', 'grok'].includes(body.vendor.toLowerCase())));
    if (!validateRequest(req, res, validResolve)) return;
    const body = req.body as Record<string, unknown>;
    type Provider = 'rainbow' | 'redeemgpt' | 'exchange' | 'cloud0301' | 'jzgoogle' | 'partner';
    const normalLength = (body.card_key as string).length <= 2048;
    const candidates: { provider: Provider; run: Promise<UpstreamResult> }[] = [];
    // The UUID check excludes values Rainbow explicitly cannot accept. It never chooses a supplier by format.
    if (normalLength && options.rainbowBaseUrl && uuid(body.card_key)) {
      candidates.push({ provider: 'rainbow', run: upstream(options, options.rainbowBaseUrl, '/api/card/check', {
        card_key: (body.card_key as string).trim().toUpperCase(),
        ...(body.vendor ? { vendor: body.vendor } : {}),
      }, false) });
    }
    if (normalLength && options.redeemgptBaseUrl) candidates.push({ provider: 'redeemgpt', run: upstream(options, options.redeemgptBaseUrl, '/api/check', { cdkey: body.card_key }, true) });
    if (normalLength && options.exchange.baseUrl) candidates.push({ provider: 'exchange', run: detectExchangeCard(options.exchange, body.card_key as string).then((check) => ({
      status: check.result.status,
      payload: { code: check.result.payload.code ?? (check.missing ? 10002 : check.recognized ? 0 : 'PROVIDER_CHECK_FAILED'),
        msg: check.result.payload.error ?? 'success', data: check.result.payload },
      requestId: null, recognized: check.recognized, missing: check.missing, retryAfter: check.result.retryAfter,
    })) });
    if (normalLength && cloud0301Configured(options.cloud0301)) candidates.push({ provider: 'cloud0301', run: detectCloud0301Card(options.cloud0301, body.card_key as string).then((check) => ({
      status: check.result.status,
      payload: { code: check.result.payload.code ?? (check.missing ? 10002 : check.recognized ? 0 : 'PROVIDER_CHECK_FAILED'),
        msg: check.result.payload.message ?? 'success', data: check.result.payload },
      requestId: null, recognized: check.recognized, missing: check.missing, retryAfter: check.result.retryAfter,
    })) });
    if (normalLength && options.jzGoogle.baseUrl) candidates.push({ provider: 'jzgoogle', run: detectJzGoogleCard(options.jzGoogle, body.card_key as string).then(check => ({ ...check, requestId: null })) });
    if (options.partner?.configured === true && partnerCode(body.card_key)) {
      candidates.push({ provider: 'partner', run: detectPartnerCard(options.partner, body.card_key.trim(), options.timeoutMs) });
    }
    if (candidates.length === 0) {
      fail(res, new ProviderError(options.rainbowBaseUrl ? 400 : 503, options.rainbowBaseUrl ? 10002 : 'NOT_CONFIGURED',
        options.rainbowBaseUrl ? 'Ключ активации недействителен.' : 'Оператор сайта ещё не подключил сервис активации.'));
      return;
    }
    const results = await Promise.allSettled(candidates.map((candidate) => candidate.run));
    const recognized: { provider: Provider; response: UpstreamResult }[] = [];
    let unresolved: ProviderError | undefined;
    let retryAfter: string | null = null;
    const collectRetryAfter = (value: string | null | undefined) => {
      if (value && /^\d{1,10}$/.test(value)) retryAfter = String(Math.max(Number(retryAfter ?? 0), Number(value)));
    };
    for (let index = 0; index < results.length; index += 1) {
      const result = results[index]!;
      const provider = candidates[index]!.provider;
      if (result.status === 'rejected') {
        if (result.reason instanceof ExchangeError || result.reason instanceof Cloud0301Error || result.reason instanceof JzGoogleError) {
          collectRetryAfter(result.reason.retryAfter);
          unresolved ??= new ProviderError(result.reason.status, result.reason.code, result.reason.message);
        } else {
          if (result.reason instanceof ProviderError) collectRetryAfter(result.reason.retryAfter);
          unresolved ??= result.reason instanceof ProviderError ? result.reason : new ProviderError(502, 'UPSTREAM_UNAVAILABLE', 'Не удалось определить поставщика ключа.');
        }
        continue;
      }
      const response = result.value;
      if (response.status >= 200 && response.status < 300 && (provider === 'exchange' || provider === 'cloud0301' || provider === 'jzgoogle' || provider === 'partner' ? response.recognized : provider === 'rainbow' ? response.payload.code === 0 : response.payload.success === true)) {
        recognized.push({ provider, response });
      } else if (!(provider === 'exchange' || provider === 'cloud0301' || provider === 'jzgoogle' || provider === 'partner' ? response.missing : provider === 'rainbow' ? response.payload.code === 10002 : response.payload.code === 'cdk.not_found')) {
        // Keep these diagnostics in case no supplier positively recognizes the key.
        unresolved ??= new ProviderError(response.status, response.payload.code as number | string ?? 'PROVIDER_CHECK_FAILED', response.payload.msg as string);
        collectRetryAfter(response.retryAfter);
      }
    }
    if (recognized.length > 1) {
      fail(res, new ProviderError(409, 'AMBIGUOUS_PROVIDER', 'Этот ключ найден у нескольких поставщиков. Обратитесь к оператору сайта.'));
      return;
    }
    // A positive ownership check is enough to route this key; unrelated supplier failures must not block it.
    const found = recognized[0];
    if (!found) {
      if (unresolved) {
        fail(res, new ProviderError(unresolved.status, unresolved.code, unresolved.message, unresolved.uncertain,
          retryAfter ?? unresolved.retryAfter));
        return;
      }
      fail(res, new ProviderError(200, 10002, 'Ключ активации недействителен. Проверьте, что скопировали его целиком.'));
      return;
    }
    const data = found.response.payload.data as Record<string, unknown>;
    const vendor = found.provider === 'exchange' || found.provider === 'cloud0301' || found.provider === 'jzgoogle' || found.provider === 'partner' ? 'chatgpt' : found.provider === 'rainbow' ? typeof body.vendor === 'string' ? body.vendor.toLowerCase() : null : data.app === 'gpt' ? 'chatgpt' : data.app === 'grok' ? 'grok' : 'claude';
    if (found.response.requestId) res.setHeader('X-Request-ID', found.response.requestId);
    res.json({ code: 0, msg: 'success', data: { provider: found.provider, vendor, card: data } });
  });

  app.use('/api/providers/redeemgpt', async (req, res) => {
    const path = req.path.slice(1);
    if (!redeemPaths.has(path)) {
      fail(res, new ProviderError(404, 90006, 'Маршрут API не найден.'), true);
      return;
    }
    if (!validateRequest(req, res, (body) => validRedeemBody(path, body), true)) return;
    if (!options.redeemgptBaseUrl) {
      fail(res, new ProviderError(503, 'NOT_CONFIGURED', 'Оператор сайта ещё не подключил этого поставщика.'), true);
      return;
    }
    try {
      const result = await upstream(options, options.redeemgptBaseUrl, `/api/${path}`, req.body, true);
      if (result.requestId) res.setHeader('X-Request-ID', result.requestId);
      if (result.retryAfter) res.setHeader('Retry-After', result.retryAfter);
      // Return documented structured business results, including processing, cooldown, and replay details.
      res.status(result.status).json(result.payload);
    } catch (error) {
      fail(res, error instanceof ProviderError ? error : new ProviderError(502, 'UPSTREAM_UNAVAILABLE', 'Не удалось получить ответ от сервиса.', mutationPaths.has(path)), true);
    }
  });
}
