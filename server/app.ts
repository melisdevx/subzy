import { PartnerClient } from './partnerClient.js';
import { registerPartnerRoutes } from './partner.js';
import express, { type ErrorRequestHandler, type Request, type Response } from 'express';
import { existsSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import type { PublicConfig } from '../src/lib/types.js';
import { providerBaseUrl, registerProviderRoutes } from './providers.js';
import { exchangeBaseUrl, registerExchangeRoutes, type ExchangeOptions } from './exchange.js';
import { cloud0301BaseUrl, cloud0301Configured, registerCloud0301Callback, registerCloud0301Routes, type Cloud0301Options } from './cloud0301.js';
import { readUpstreamJson, upstreamRetryAfter } from './upstream.js';
import { jzGoogleBaseUrl, registerJzGoogleRoutes, type JzGoogleOptions } from './jzGoogle.js';

export const API_PATHS = [
  '/api/card/inventory',
  '/api/card/check',
  '/api/card/batch-query',
  '/api/card/account-query',
  '/api/card/disable',
  '/api/task/inspect-chatgpt',
  '/api/task/inspect-claude',
  '/api/task/inspect-grok',
  '/api/task/create',
  '/api/task/query',
  '/api/task/repair',
] as const;

const allowedPaths = new Set<string>(API_PATHS);
const mutations = new Set(['/api/task/create', '/api/task/repair', '/api/card/disable']);
const vendors = new Set(['claude', 'chatgpt', 'grok']);
const uuidPattern = /^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;

export interface AppOptions {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  fetch?: typeof fetch;
  distPath?: string;
  shutdownSignal?: AbortSignal;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown, maxLength = Number.MAX_SAFE_INTEGER): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength;
}

function nullableText(value: unknown) {
  return value === null || typeof value === 'string';
}

function uuid(value: unknown) {
  return typeof value === 'string' && uuidPattern.test(value.trim());
}

function vendor(value: unknown) {
  return typeof value === 'string' && vendors.has(value.toLowerCase());
}

function validBody(path: string, body: unknown): body is Record<string, unknown> {
  if (!isRecord(body)) return false;
  const fields: Record<string, string[]> = {
    '/api/card/inventory': ['vendor'],
    '/api/card/check': ['card_key', 'vendor'],
    '/api/card/batch-query': ['card_keys'],
    '/api/card/account-query': ['account'],
    '/api/card/disable': ['card_key'],
    '/api/task/inspect-chatgpt': ['id', 'access_token'],
    '/api/task/inspect-claude': ['id'],
    '/api/task/inspect-grok': ['id'],
    '/api/task/create': ['vendor', 'card_key', 'inspection_key'],
    '/api/task/query': ['task_id'],
    '/api/task/repair': ['vendor', 'task_id', 'card_key', 'credential'],
  };
  const permitted = new Set(fields[path]);
  if (Object.keys(body).some((key) => !permitted.has(key))) return false;

  switch (path) {
    case '/api/card/inventory': return vendor(body.vendor);
    case '/api/card/check': return uuid(body.card_key) && (!Object.hasOwn(body, 'vendor') || vendor(body.vendor));
    case '/api/card/batch-query': return Array.isArray(body.card_keys) && body.card_keys.length >= 1 && body.card_keys.length <= 100 && body.card_keys.every(uuid);
    case '/api/card/account-query': return text(body.account, 128);
    case '/api/card/disable': return uuid(body.card_key);
    case '/api/task/inspect-chatgpt': return (Object.hasOwn(body, 'id') !== Object.hasOwn(body, 'access_token')) && (Object.hasOwn(body, 'id') ? uuid(body.id) : text(body.access_token));
    case '/api/task/inspect-claude':
    case '/api/task/inspect-grok': return uuid(body.id);
    case '/api/task/create': return vendor(body.vendor) && uuid(body.card_key) && text(body.inspection_key);
    case '/api/task/query': return text(body.task_id, 64);
    case '/api/task/repair': return typeof body.vendor === 'string' && body.vendor.toLowerCase() === 'claude' && text(body.task_id, 64) && uuid(body.card_key) && text(body.credential, 8192);
    default: return false;
  }
}

function validCard(value: unknown) {
  return isRecord(value) && typeof value.card_key === 'string' && (value.vendor === null || vendor(value.vendor))
    && nullableText(value.alias) && nullableText(value.specified_account) && nullableText(value.used_account_identifier)
    && [0, 1, 2].includes(value.status as number) && typeof value.status_text === 'string'
    && typeof value.available === 'boolean' && nullableText(value.used_at);
}

function validData(path: string, data: unknown) {
  if (path === '/api/card/inventory') {
    return Array.isArray(data) && data.every((item) => isRecord(item) && typeof item.name === 'string'
      && ['high', 'low', 'none'].includes(item.level as string) && Number.isInteger(item.count) && (item.count as number) >= 0);
  }
  if (path === '/api/card/batch-query' || path === '/api/card/account-query') return Array.isArray(data) && data.every(validCard);
  if (path === '/api/card/disable') return validCard(data);
  if (!isRecord(data)) return false;
  switch (path) {
    case '/api/card/check': return typeof data.status_text === 'string' && typeof data.available === 'boolean' && typeof data.plan === 'string' && nullableText(data.task_id);
    case '/api/task/inspect-chatgpt':
    case '/api/task/inspect-claude':
    case '/api/task/inspect-grok': return uuid(data.id) && typeof data.identifier === 'string' && text(data.inspection_key) && (data.plan === undefined || typeof data.plan === 'string');
    case '/api/task/create':
    case '/api/task/query': return text(data.id) && ['queued', 'processing', 'completed', 'failed'].includes(data.status as string)
      && nullableText(data.status_text) && typeof data.plan === 'string'
      && (data.queue_position === undefined || data.queue_position === null || (Number.isInteger(data.queue_position) && (data.queue_position as number) >= 0));
    case '/api/task/repair': return typeof data.status_text === 'string' && Object.hasOwn(data, 'result');
    default: return false;
  }
}

function publicRainbowData(path: string, data: unknown): unknown {
  const cardFields = ['card_key', 'vendor', 'alias', 'specified_account', 'used_account_identifier', 'status', 'status_text', 'available', 'used_at'];
  const fields = path === '/api/card/inventory' ? ['name', 'level', 'count']
    : ['/api/card/batch-query', '/api/card/account-query', '/api/card/disable'].includes(path) ? cardFields
    : path === '/api/card/check' ? ['status_text', 'available', 'plan', 'task_id']
    : path.startsWith('/api/task/inspect-') ? ['id', 'identifier', 'plan', 'inspection_key']
    : path === '/api/task/repair' ? ['status_text', 'result'] : ['id', 'status', 'status_text', 'plan', 'queue_position'];
  const select = (value: unknown) => isRecord(value) ? Object.fromEntries(Object.entries(value).filter(([field]) => fields.includes(field))) : value;
  return Array.isArray(data) ? data.map(select) : select(data);
}

function configuredBaseUrl(env: NodeJS.ProcessEnv): string | null {
  const value = env.API_BASE_URL?.trim();
  if (!value) return null;
  try {
    const parsed = new URL(value);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    return parsed.href.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

function failure(res: Response, status: number, code: number | string, msg: string, uncertain = false) {
  return res.status(status).json({ code, msg, data: null, ...(uncertain ? { uncertain: true } : {}) });
}

export function createApp(options: AppOptions = {}) {
  const env = options.env ?? process.env;
  const baseUrl = configuredBaseUrl(env);
  const redeemgptBaseUrl = providerBaseUrl(env.REDEEMGPT_API_BASE_URL ?? 'https://redeemgpt.com');
  const upstreamFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 25_000;
  const exchange: ExchangeOptions = { baseUrl: exchangeBaseUrl(env.EXCHANGE_API_BASE_URL), apiKey: env.EXCHANGE_API_KEY?.trim() || null,
    upstreamFetch, timeoutMs, mutationTimeoutMs: options.timeoutMs ?? 60_000, shutdownSignal: options.shutdownSignal };
  const cloud0301: Cloud0301Options = {
    baseUrl: cloud0301BaseUrl(env.CLOUD0301_API_BASE_URL ?? 'https://0301.cloud'),
    apiKey: env.CLOUD0301_API_KEY?.trim() || null,
    apiSecret: env.CLOUD0301_API_SECRET?.trim() || null,
    storePath: resolve(env.CLOUD0301_STORE_PATH?.trim() || 'data/cloud0301-orders.json'),
    upstreamFetch, timeoutMs, mutationTimeoutMs: options.timeoutMs ?? 60_000, shutdownSignal: options.shutdownSignal,
  };
  const jzGoogle: JzGoogleOptions = {
    baseUrl: jzGoogleBaseUrl(env.JZ_GOOGLE_API_BASE_URL ?? 'https://jzchong.com'),
    storePath: resolve(env.JZ_GOOGLE_STORE_PATH?.trim() || 'data/jz-google-operations.json'),
    upstreamFetch, timeoutMs, mutationTimeoutMs: options.timeoutMs ?? 120_000,
    shutdownSignal: options.shutdownSignal,
  };
  const partner = new PartnerClient({
    origin: env.PARTNER_API_ORIGIN, apiKey: env.PARTNER_API_KEY, apiSecret: env.PARTNER_API_SECRET,
    upstreamFetch, shutdownSignal: options.shutdownSignal,
  });
  const app = express();
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "frame-ancestors 'none'; base-uri 'self'; object-src 'none'");
    next();
  });
  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  // HMAC verification requires the exact bytes received, before the JSON parser.
  registerCloud0301Callback(app, cloud0301);
  // The partner batch endpoint has a documented 1 MB limit; session requests elsewhere stay bounded at 64 kB.
  app.use('/api/providers/exchange/partner/tasks/batch', express.json({ limit: '1mb', strict: true }));
  // 0301 accepts full Auth Session JSON; use a bounded budget including its envelope.
  app.use('/api/providers/cloud0301/orders', express.json({ limit: '1mb', strict: true }));
  app.use('/api/providers/jzgoogle/redeem', express.json({ limit: '1mb', strict: true }));
  registerPartnerRoutes(app, partner, resolve(env.PARTNER_STORE_PATH?.trim() || 'data/partner-activations'),
    env.PARTNER_ADMIN_TOKEN?.trim(), options.timeoutMs);
  app.use('/api', express.json({ limit: '64kb', strict: true }));

  const config: PublicConfig = {
    configured: baseUrl !== null || redeemgptBaseUrl !== null || exchange.baseUrl !== null || cloud0301Configured(cloud0301) || jzGoogle.baseUrl !== null || partner.configured,
    providers: { rainbow: { configured: baseUrl !== null }, redeemgpt: { configured: redeemgptBaseUrl !== null },
      exchange: { configured: exchange.baseUrl !== null, batchConfigured: exchange.baseUrl !== null && exchange.apiKey !== null },
      cloud0301: { configured: cloud0301Configured(cloud0301) }, jzgoogle: { configured: jzGoogle.baseUrl !== null }, ...(partner.configured ? { partner: { configured: true } } : {}) },
    clientVersion: env.CLIENT_VERSION?.trim() || null,
  };
  app.get('/api/config', (_req, res) => res.json(config));

  registerProviderRoutes(app, {
    rainbowBaseUrl: baseUrl, redeemgptBaseUrl, clientVersion: config.clientVersion,
    upstreamFetch, timeoutMs, mutationTimeoutMs: options.timeoutMs ?? 60_000,
    validRainbowCheck: (data) => validData('/api/card/check', data), exchange, cloud0301, jzGoogle, partner,
  });
  registerExchangeRoutes(app, exchange);
  registerCloud0301Routes(app, cloud0301);
  registerJzGoogleRoutes(app, jzGoogle);

  app.use('/api', async (req: Request, res: Response) => {
    const path = `/api${req.path}`;
    if (!allowedPaths.has(path)) {
      failure(res, 404, 90006, 'Маршрут API не найден.');
      return;
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      failure(res, 405, 90007, 'Этот маршрут поддерживает только POST.');
      return;
    }
    if (req.query && Object.keys(req.query).length > 0) {
      failure(res, 400, 90004, 'Параметры необходимо передавать в теле JSON.');
      return;
    }
    const body: unknown = req.body ?? {};
    const hasBody = Number(req.headers['content-length'] ?? 0) > 0 || req.headers['transfer-encoding'] !== undefined;
    if ((hasBody && !req.is('application/json')) || !validBody(path, body)) {
      failure(res, 400, 90004, 'Проверьте правильность заполнения полей.');
      return;
    }
    if (!baseUrl) {
      failure(res, 503, 'NOT_CONFIGURED', 'Оператор сайта ещё не подключил сервис активации.');
      return;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    let sent = false;
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
      if (config.clientVersion) headers['X-Client-Version'] = config.clientVersion;
      sent = true;
      const response = await upstreamFetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
        redirect: 'error',
      });
      const retryAfter = upstreamRetryAfter(response);
      if (retryAfter) res.setHeader('Retry-After', retryAfter);
      let payload: unknown;
      try {
        payload = await readUpstreamJson(response);
      } catch (error) {
        if (controller.signal.aborted) throw error;
        failure(res, 502, 'UPSTREAM_INVALID_RESPONSE', 'Сервис вернул некорректный ответ.', mutations.has(path));
        return;
      }
      const wrongIdentity = isRecord(payload) && payload.code === 0 && isRecord(payload.data)
        && ((path === '/api/task/query' && payload.data.id !== (body.task_id as string).trim())
          || (path.startsWith('/api/task/inspect-') && typeof body.id === 'string'
            && (typeof payload.data.id !== 'string' || payload.data.id.toLowerCase() !== body.id.trim().toLowerCase())));
      if (!isRecord(payload) || !Number.isInteger(payload.code) || typeof payload.msg !== 'string' || wrongIdentity
        || !Object.hasOwn(payload, 'data') || (payload.code === 0 && (!response.ok || !validData(path, payload.data)))) {
        failure(res, 502, 'UPSTREAM_INVALID_RESPONSE', 'Сервис вернул некорректный ответ.', mutations.has(path));
        return;
      }
      res.status(response.status).json({ code: payload.code, msg: payload.msg,
        data: payload.code === 0 ? publicRainbowData(path, payload.data) : payload.data });
    } catch {
      const timedOut = controller.signal.aborted;
      failure(res, timedOut ? 504 : 502, timedOut ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_UNAVAILABLE',
        timedOut ? 'Сервис не ответил вовремя.' : 'Не удалось получить ответ от сервиса.', sent && mutations.has(path));
    } finally {
      clearTimeout(timeout);
    }
  });

  const distPath = options.distPath ?? resolve(process.cwd(), 'dist');
  const tutorialHost = (env.TUTORIAL_DOMAIN?.trim() || 'tutorial.subzy.store').toLowerCase().replace(/\.$/, '');
  const tutorialIndex = resolve(distPath, 'tutorial/index.html');
  const isTutorialHost = (req: Request) => (req.hostname || '').toLowerCase().replace(/\.$/, '') === tutorialHost;
  if (existsSync(resolve(distPath, 'index.html'))) {
    app.use((req, res, next) => {
      if (['GET', 'HEAD'].includes(req.method) && req.path === '/index.html' && isTutorialHost(req)) {
        if (!existsSync(tutorialIndex)) { res.sendStatus(404); return; }
        res.sendFile(tutorialIndex);
        return;
      }
      next();
    });
    app.use(express.static(distPath, { index: false }));
    app.use((req, res, next) => {
      if (!['GET', 'HEAD'].includes(req.method) || !req.accepts('html') || extname(req.path)) {
        next();
        return;
      }
      // Express does not trust proxy headers: only Host selects the separate site.
      // The /tutorial prefix also provides a preview with the regular local start.
      const tutorialRequest = isTutorialHost(req)
        || req.path === '/tutorial' || req.path.startsWith('/tutorial/');
      const entry = tutorialRequest ? tutorialIndex : resolve(distPath, 'index.html');
      if (!existsSync(entry)) { next(); return; }
      res.sendFile(entry);
    });
  }

  const errorHandler: ErrorRequestHandler = (_error, _req, res, _next) => {
    // Bodies can contain credentials: deliberately omit request and error logging.
    if (res.headersSent) { _next(_error); return; }
    const oversized = isRecord(_error) && _error.type === 'entity.too.large';
    const malformed = isRecord(_error) && typeof _error.type === 'string' && [
      'entity.parse.failed', 'entity.too.large', 'request.aborted', 'request.size.invalid', 'encoding.unsupported', 'charset.unsupported',
    ].includes(_error.type);
    const status = oversized ? 413 : malformed ? 400 : 500;
    const message = malformed ? 'Тело запроса должно быть корректным JSON допустимого размера.' : 'Не удалось обработать запрос.';
    if (_req.path.startsWith('/api/providers/jzgoogle/')) {
      res.status(status).json({ code: malformed ? 40001 : 50000, message, data: null });
    } else if (_req.path.startsWith('/api/providers/cloud0301/')) {
      res.status(status).json({ code: oversized ? 'payload_too_large' : malformed ? 'invalid_request' : 'server_error', message });
    } else if (_req.path.startsWith('/api/providers/exchange/')) {
      res.status(status).json({ code: oversized ? 'payload_too_large' : malformed ? 'invalid_request' : 'server_error', error: message });
    } else if (_req.path.startsWith('/api/providers/redeemgpt/')) {
      res.status(status).json({ success: false, code: malformed ? 90004 : 'server.internal_error', msg: message, data: null });
    } else {
      failure(res, status, malformed ? 90004 : 'server.internal_error', message);
    }
  };
  app.use(errorHandler);
  return app;
}
