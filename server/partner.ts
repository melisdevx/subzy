import express, { type Express, type Request, type Response } from 'express';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { link, mkdir, open, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { partnerAmount, partnerCurrency, partnerDateTime, partnerInvoiceLink, validPartnerPreflight } from '../src/lib/partnerContract.js';
import { requestFields, sourceSession } from './partnerSession.js';
import type { PartnerClient } from './partnerClient.js';

const prefix = '/api/providers/partner';
const idPattern = /^[0-9a-f]{32}$/;
const keyPattern = /^[A-Za-z0-9_-]{16,80}$/;
const statuses = ['processing', 'requires_attention', 'requires_verification', 'completed', 'failed'];
const stripeFields = ['paymentIntentId', 'publishableKey', 'clientSecret', 'expiresAt', 'serverTime', 'serverElapsed'];
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const matches = (value: unknown, pattern: RegExp): value is string => typeof value === 'string' && pattern.test(value);
const only = (body: Record<string, unknown>, ...fields: string[]) => Object.keys(body).every(key => fields.includes(key));
const pick = (value: Record<string, unknown>, fields: string[]) => Object.fromEntries(fields
  .filter(key => ['string', 'number', 'boolean'].includes(typeof value[key])).map(key => [key, value[key]]));
const textList = (value: unknown) => Array.isArray(value) ? value.filter(item => matches(item, /^[A-Za-z0-9_.]{1,80}$/)) : undefined;
const validToken = (value: unknown): value is string => typeof value === 'string' && value.length > 0
  && Buffer.byteLength(value) <= 8192 && value.trim() === value && !/[\r\n\0]/.test(value);

export function partnerCode(value: unknown): value is string {
  return typeof value === 'string' && validToken(value.trim()) && !/[\r\n\0]/.test(value);
}

function validBody(body: Record<string, unknown>, quote: boolean) {
  if (!only(body, 'code', 'credential', 'consent', 'confirmed', ...(quote ? ['quote_id'] : []))
    || !partnerCode(body.code) || body.consent !== true || body.confirmed !== true
    || (body.quote_id !== undefined && !matches(body.quote_id, /^\d{1,20}\.[a-f0-9]{64}$/))) return false;
  const credential = body.credential;
  if (!isRecord(credential) || !only(credential, 'mode', 'session') || credential.mode !== 'session') return false;
  const raw = credential.session;
  if (typeof raw !== 'string' && !isRecord(raw)) return false;
  try {
    const session = typeof raw === 'string' ? JSON.parse(raw) as unknown : raw;
    return Buffer.byteLength(typeof raw === 'string' ? raw : JSON.stringify(raw)) <= 256 * 1024
      && isRecord(session) && [session.sessionToken, session.session_token, isRecord(session.token) && session.token.sessionToken].some(validToken);
  } catch { return false; }
}

function activation(payload: unknown) {
  if (!isRecord(payload) || !matches(payload.id, idPattern) || typeof payload.status !== 'string' || !statuses.includes(payload.status)
    || (payload.created_at !== undefined && !partnerDateTime(payload.created_at))) return null;
  return { id: payload.id, status: payload.status, created_at: payload.created_at };
}

export function registerPartnerRoutes(app: Express, client: PartnerClient, storage: string, adminToken: string | undefined, timeoutOverride?: number) {
  const reportedErrors = new Set([
    'invalid_request', 'unauthorized', 'not_found', 'idempotency_conflict', 'code_unavailable',
    'upgrade_confirmation_required', 'upgrade_quote_unavailable', 'upgrade_quote_changed', 'upgrade_quote_expired',
    'payload_too_large', 'unsupported_media_type', 'unsupported_subscription', 'account_ineligible', 'rate_limited',
    'service_unavailable', 'recovery_in_progress', 'recovery_not_required', 'verification_unavailable',
    'verification_expired', 'invoice_unavailable', 'retry_unavailable',
  ]);
  const activeChallenges = new Set<string>();
  const attempts = new Map<string, { activationId: string; owner: string; token: string; until: number }>();
  const saved = async (name: string) => {
    try { return await readFile(join(storage, name), 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  };
  async function claim(name: string, value: string) {
    await mkdir(storage, { recursive: true, mode: 0o700 });
    const previous = await saved(name);
    if (previous !== null) return previous === value;
    const temporary = join(storage, '.pending-' + randomUUID());
    const file = await open(temporary, 'wx', 0o600);
    try {
      try {
        await file.writeFile(value);
        await file.sync();
      } finally { await file.close(); }
      try { await link(temporary, join(storage, name)); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (await saved(name) !== value) return false;
      }
      const directory = await open(storage, 'r');
      try { await directory.sync(); }
      finally { await directory.close(); }
      return true;
    } finally { await unlink(temporary); }
  }

  const rawRequests = new WeakMap<object, string>();
  const parser = (limit: number, capture: boolean) => express.json({ limit, strict: true,
    verify: capture ? (req, _res, buffer) => { rawRequests.set(req, buffer.toString('utf8')); } : undefined });

  app.use(prefix, (req, res, next) => {
    if (req.method !== 'POST') return next();
    if (!req.is('application/json')) return res.status(415).json({ error: 'unsupported_media_type' });
    const limit = req.path.endsWith('/stripe/complete') ? 1024
      : ['/cdk/preview', '/activations/by-code', '/activations/query'].includes(req.path) ? 16 * 1024 : 2 * 1024 * 1024;
    return parser(limit, limit === 2 * 1024 * 1024 || req.path === '/activations/query')(req, res, next);
  });
  app.use(prefix, async (req: Request, res: Response) => {
    const fail = (status: number, error: string) => res.status(status).json({ error });
    if (!client.configured) return fail(503, 'not_configured');
    const path = req.path;
    const method = req.method;
    const key = req.get('Idempotency-Key');
    const browserKey = req.get('X-Partner-Owner');
    const owner = matches(browserKey, keyPattern) ? hash(browserKey) : '';
    const body = req.body;
    const match = /^\/activations\/([0-9a-f]{32})(\/(?:stripe(?:\/complete)?|invoice|retry))?$/.exec(path);
    const id = match?.[1];
    const action = match?.[2];
    const admin = (path === '/activations' && method === 'GET') || path === '/activations/query';
    if (admin && (!adminToken || !timingSafeEqual(Buffer.from(hash(req.get('Authorization') ?? '')), Buffer.from(hash('Bearer ' + adminToken))))) {
      return fail(403, 'forbidden');
    }
    if (!admin && !owner) return fail(403, 'forbidden');
    let outbound: unknown;
    let endpoint = path;
    let batchLength: number | undefined;
    let batchIds: string[] | undefined;
    let mutation = false;
    let requestLookup = false;
    const query = new URL(req.originalUrl, 'http://localhost').searchParams;
    if (query.size && !(path === '/activations' && method === 'GET')) return fail(400, 'invalid_request');

    try {
      if (method === 'GET' && ['/ping', '/plans', '/activations/by-request', '/activations'].includes(path)) {
        if (path === '/activations/by-request') {
          requestLookup = true;
          if (!matches(key, keyPattern)) return fail(400, 'invalid_request');
          const record = await saved('request-' + hash(key));
          if (!record?.startsWith(owner + ':') || record.startsWith(owner + ':/account/recover-subscription:')) return fail(404, 'not_found');
        }
        if (path === '/activations') {
          if ([...query.keys()].some(name => !['cursor', 'limit'].includes(name) || query.getAll(name).length !== 1)
            || (query.has('limit') && !/^(?:[1-9]\d?|100)$/.test(query.get('limit')!)) || (query.has('cursor') && !query.get('cursor'))) return fail(400, 'invalid_request');
          if (query.size) endpoint += '?' + query;
        }
      } else if (id && ((!action || action === '/stripe' || action === '/invoice') ? method === 'GET' : method === 'POST')) {
        if (await saved('activation-' + id) !== owner) return fail(404, 'not_found');
        if (action === '/stripe/complete') {
          const attemptRef = isRecord(body) && only(body, 'attemptRef') ? body.attemptRef : undefined;
          const attempt = typeof attemptRef === 'string' ? attempts.get(attemptRef) : undefined;
          if (!attempt || attempt.owner !== owner || attempt.activationId !== id) return fail(409, 'verification_unavailable');
          attempts.delete(attemptRef as string);
          if (attempt.until <= Date.now()) return fail(410, 'verification_expired');
          outbound = { challenge_token: attempt.token };
        } else if (action === '/retry') {
          mutation = true;
        }
      } else if (method === 'POST' && ['/activations', '/account/preflight', '/account/recover-subscription'].includes(path)) {
        mutation = path !== '/account/preflight';
      } else if (method === 'POST' && ['/cdk/preview', '/activations/by-code'].includes(path)) {
        if (!isRecord(body) || !only(body, 'code') || !partnerCode(body.code)) return fail(400, 'invalid_request');
        outbound = { code: body.code.trim() };
      } else if (method === 'POST' && path === '/activations/query') {
        if (!isRecord(body) || Object.keys(body).length !== 1) return fail(400, 'invalid_request');
        try {
          if (requestFields(rawRequests.get(req) ?? '').size !== 1) return fail(400, 'invalid_request');
        } catch { return fail(400, 'invalid_request'); }
        const byId = Object.hasOwn(body, 'ids');
        const values = byId ? body.ids : body.request_keys;
        if (!Array.isArray(values) || values.length < 1 || values.length > 100
          || !values.every(value => matches(value, byId ? idPattern : keyPattern))) return fail(400, 'invalid_request');
        batchLength = values.length;
        if (byId) batchIds = values;
        outbound = body;
      } else return fail(404, 'not_found');

      if (mutation || path === '/account/preflight') {
        if (!isRecord(body) || !isRecord(body.credential)) return fail(400, 'invalid_request');
        try {
          const raw = rawRequests.get(req);
          if (raw) {
            const session = sourceSession(raw);
            if (session !== undefined) body.credential.session = session;
          }
        } catch { return fail(400, 'invalid_request'); }
        if (!validBody(body, path === '/activations')) return fail(400, 'invalid_request');
        outbound = { code: (body.code as string).trim(), credential: { mode: 'session', session: body.credential.session },
          consent: true, confirmed: true, ...(body.quote_id === undefined ? {} : { quote_id: body.quote_id }) };
      }
      if (mutation) {
        if (!matches(key, keyPattern)) return fail(400, 'invalid_request');
        const entry = owner + ':' + path + ':' + hash(JSON.stringify(outbound));
        if (!await claim('request-' + hash(key), entry)) return fail(409, 'idempotency_conflict');
      }

      const stripeId = action === '/stripe' || action === '/stripe/complete' ? id : undefined;
      if (stripeId && activeChallenges.has(stripeId)) return fail(409, 'verification_unavailable');
      if (stripeId) activeChallenges.add(stripeId);
      const stripeRequestedAt = Date.now();
      try {
        const result = await client.call(endpoint, { body: outbound, key: mutation || requestLookup ? key : undefined, timeout: timeoutOverride });
        if (result.retryAfter) res.setHeader('Retry-After', result.retryAfter);
        const { payload, status } = result;
        if (status >= 400) {
          const error = typeof payload.error === 'string' && reportedErrors.has(payload.error) ? payload.error : 'service_unavailable';
          const reason = matches(payload.reason, /^[a-z][a-z0-9_]{0,79}$/) ? payload.reason : undefined;
          return res.status(status).json({ error, reason, warnings: textList(payload.warnings), missing: textList(payload.missing) });
        }
        let response: unknown;
        if (action === '/stripe') {
          const params = pick(payload, stripeFields);
          const { challenge_token: token, expiresAt, serverTime, serverElapsed } = payload;
          if (!stripeFields.slice(0, 3).every(field => typeof params[field] === 'string' && !!params[field])
            || typeof token !== 'string' || !token || typeof expiresAt !== 'number' || typeof serverTime !== 'number'
            || typeof serverElapsed !== 'number' || ![expiresAt, serverTime, serverElapsed].every(Number.isFinite)) return fail(502, 'invalid_response');
          const now = Date.now();
          for (const [ref, attempt] of attempts) if (attempt.until <= now || attempt.activationId === id) attempts.delete(ref);
          const attemptRef = randomUUID();
          const until = now + Math.min(180_000, expiresAt - serverTime) - Math.max(0, now - stripeRequestedAt - serverElapsed);
          if (until <= now) return fail(410, 'verification_expired');
          attempts.set(attemptRef, { activationId: id!, owner, token, until });
          response = { params, attemptRef };
        } else if (action === '/stripe/complete') {
          response = pick(payload, ['granted', 'retry_allowed', 'attempts_left', 'expired', 'exhausted']);
        } else if (action === '/invoice') {
          if (payload.id !== id || !partnerInvoiceLink(payload.invoice_url)
            || (payload.currency !== undefined && !partnerCurrency(payload.currency))
            || (payload.final_amount_minor !== undefined && (!partnerAmount(payload.final_amount_minor) || !partnerCurrency(payload.currency)))) {
            return fail(502, 'invalid_response');
          }
          response = pick(payload, ['id', 'invoice_url', 'currency', 'final_amount_minor']);
        } else if (id || requestLookup || (path === '/activations' && mutation) || path === '/activations/by-code') {
          response = activation(payload);
          if (!response || (id && action !== '/retry' && payload.id !== id)) return fail(502, 'invalid_response');
          if ((mutation || requestLookup) && !await claim('activation-' + payload.id, owner)) return fail(409, 'forbidden');
        } else if (admin) {
          const snapshots = payload.items;
          if (!Array.isArray(snapshots)) return fail(502, 'invalid_response');
          const items = snapshots.map(activation);
          if (batchLength !== undefined) {
            if (items.length !== batchLength || items.some((item, index) => item
              ? batchIds !== undefined && item.id !== batchIds[index] : snapshots[index] !== null)) return fail(502, 'invalid_response');
            response = { items };
          } else {
            if (items.length > Number(query.get('limit') ?? '25') || items.some(item => !item || item.created_at === undefined)
              || new Set(items.map(item => item?.id)).size !== items.length
              || (payload.next_cursor !== undefined && (typeof payload.next_cursor !== 'string' || !payload.next_cursor.trim()))) {
              return fail(502, 'invalid_response');
            }
            response = { items, next_cursor: payload.next_cursor };
          }
        } else if (path === '/account/preflight') {
          if (!validPartnerPreflight(payload)) return fail(502, 'invalid_response');
          response = { ...pick(payload, ['eligible', 'upgrade_confirmation_required', 'product', 'plan']),
            quote: isRecord(payload.quote) ? pick(payload.quote, ['quote_id', 'expires_at', 'amount_minor', 'minor_unit_exponent', 'currency', 'country']) : undefined,
            warnings: Array.isArray(payload.warnings) ? payload.warnings.filter(isRecord).map(warning => ({
              code: matches(warning.code, /^[A-Z0-9_]{1,80}$/) ? warning.code : undefined, missing: textList(warning.missing) })) : undefined,
            account: isRecord(payload.account) ? pick(payload.account, ['current_plan', 'subscription_has_active', 'subscription_will_renew']) : undefined };
        } else if (path === '/cdk/preview') response = pick(payload, ['available', 'product', 'plan']);
        else if (path === '/account/recover-subscription') response = pick(payload, ['status']);
        else if (path === '/ping') response = { ok: payload.ok === true };
        else if (Array.isArray(payload.plans)) {
          response = { plans: payload.plans.filter(isRecord).filter(plan => plan.product === 'gpt'
            && matches(plan.plan, /^[a-z0-9_]{1,80}$/)).map(plan => pick(plan, ['product', 'plan'])) };
        } else return fail(502, 'invalid_response');
        return res.status(status).json(response);
      } finally { if (stripeId) activeChallenges.delete(stripeId); }
    } catch {
      return fail(503, 'service_unavailable');
    }
  });
  app.use(prefix, (error: { status?: number }, _req: Request, res: Response, _next: express.NextFunction) => {
    res.status(error.status === 413 ? 413 : 400).json({ error: error.status === 413 ? 'payload_too_large' : 'invalid_request' });
  });
}
