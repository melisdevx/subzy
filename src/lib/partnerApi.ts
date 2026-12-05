import { partnerInvoiceLink, validPartnerPreflight } from './partnerContract';

const ROOT = '/api/providers/partner';
const OWNER_STORAGE_KEY = 'partner.owner';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SUPPLIER_REQUEST_KEY = /^[A-Za-z0-9_-]{16,80}$/;
const INVALID_TEXT = /[\r\n\0]/;
const encoder = new TextEncoder();

export type PartnerActivationStatus =
  | 'processing' | 'completed' | 'failed' | 'requires_attention' | 'requires_verification';

export interface PartnerActivation {
  id: string;
  status: PartnerActivationStatus;
}

export interface PartnerPlan {
  product: 'gpt';
  plan: string;
}

export interface PartnerPreview extends PartnerPlan {
  available: boolean;
}

export interface PartnerAccountInput {
  code: string;
  credential: { mode: 'session'; session: string | Record<string, unknown> };
  consent: true;
  confirmed: true;
}

export interface PartnerCreateInput extends PartnerAccountInput {
  quote_id?: string;
}

export interface PartnerQuote {
  amount_minor: number;
  currency: string;
  country?: string;
  minor_unit_exponent?: number;
  quote_id?: string;
  expires_at?: string;
}

export interface PartnerPreflight extends PartnerPlan {
  eligible: boolean;
  upgrade_confirmation_required?: boolean;
  account?: {
    current_plan?: string;
    subscription_has_active?: boolean;
    subscription_will_renew?: boolean;
  };
  quote?: PartnerQuote;
  warnings?: { code: string; missing?: string[] }[];
}

export interface PartnerInvoice {
  id: string;
  invoice_url: string;
  currency?: string;
  final_amount_minor?: number;
}

export interface PartnerHistory {
  items: (PartnerActivation & { created_at?: string } | null)[];
  next_cursor?: string;
}

export type PartnerQuery =
  | { ids: readonly string[]; request_keys?: never }
  | { request_keys: readonly string[]; ids?: never };

export interface PartnerStripeResult {
  granted: boolean;
  retry_allowed?: boolean;
  attempts_left?: number;
  expired?: boolean;
  exhausted?: boolean;
}

export type PartnerStripeFactory = (publishableKey: string) => {
  handleNextAction(options: { clientSecret: string }): Promise<{
    paymentIntent?: { id: string };
    error?: unknown;
  }>;
};

export interface PartnerResponse<T> {
  status: number;
  data: T;
  /** Delay in seconds. */
  retryAfter: number | null;
}

export interface PartnerOptions {
  signal?: AbortSignal;
}

export interface PartnerAdminOptions extends PartnerOptions {
  adminToken?: string;
}

export class PartnerApiError extends Error {
  constructor(
    readonly code: string,
    readonly status?: number,
    readonly retryAfter: number | null = null,
    readonly uncertain = false,
    readonly reason?: string,
    readonly warnings?: string[],
    readonly missing?: string[],
  ) {
    super(code);
    this.name = 'PartnerApiError';
  }
}

export function createPartnerRequestKey(): string {
  return crypto.randomUUID();
}

function ownerId(): string {
  try {
    const stored = localStorage.getItem(OWNER_STORAGE_KEY);
    if (stored && UUID.test(stored)) return stored;
    const owner = createPartnerRequestKey();
    localStorage.setItem(OWNER_STORAGE_KEY, owner);
    return owner;
  } catch {
    throw new PartnerApiError('owner_storage_unavailable');
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function invalid(): never {
  throw new PartnerApiError('invalid_request');
}

function requestKey(key: string): string {
  return UUID.test(key) ? key : invalid();
}

function activationPath(id: string): string {
  if (!/^[0-9a-f]{32}$/.test(id)) invalid();
  return '/activations/' + id;
}

function codeValue(value: string): string {
  const code = value.trim();
  if (!code || INVALID_TEXT.test(code) || encoder.encode(code).length > 8192) invalid();
  return code;
}

function accountBody(input: PartnerAccountInput): PartnerAccountInput {
  const { credential, consent, confirmed } = input;
  if (credential?.mode !== 'session' || consent !== true || confirmed !== true) invalid();
  const { session } = credential;
  let parsed: unknown;
  let serialized: string;
  try {
    serialized = typeof session === 'string' ? session : JSON.stringify(session);
    parsed = JSON.parse(serialized);
  } catch {
    invalid();
  }
  if (!record(parsed) || encoder.encode(serialized).length > 262_144) invalid();
  const nested = record(parsed.token) ? parsed.token.sessionToken : undefined;
  const hasToken = [parsed.sessionToken, parsed.session_token, nested].some(
    (token) => typeof token === 'string' && token.length > 0 && token === token.trim()
      && !INVALID_TEXT.test(token) && encoder.encode(token).length <= 8192,
  );
  if (!hasToken) invalid();
  return { code: codeValue(input.code), credential: { mode: 'session', session }, consent, confirmed };
}

function retryDelay(value: string | null): number | null {
  if (!value) return null;
  if (/^\d+$/.test(value)) {
    const seconds = Number(value);
    return Number.isSafeInteger(seconds) ? seconds : null;
  }
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, Math.ceil((date - Date.now()) / 1000)) : null;
}

function identifier(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-z][a-z0-9_]{0,79}$/i.test(value) ? value : undefined;
}

function identifiers(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.flatMap((item) => identifier(item) ?? []) : undefined;
}

interface RequestOptions extends PartnerOptions {
  body?: object;
  key?: string;
  adminToken?: string;
  timeout?: number;
  mutation?: boolean;
  maxBytes?: number;
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<PartnerResponse<T>> {
  const { body, key, adminToken, signal, timeout = 35_000, mutation = false, maxBytes = 16_384 } = options;
  signal?.throwIfAborted();
  let json: string | undefined;
  if (body !== undefined) {
    try {
      json = JSON.stringify(body);
    } catch {
      invalid();
    }
    if (encoder.encode(json).length > maxBytes) throw new PartnerApiError('payload_too_large');
  }

  const headers = new Headers({ Accept: 'application/json', 'X-Partner-Owner': ownerId() });
  if (json !== undefined) headers.set('Content-Type', 'application/json');
  if (key !== undefined) {
    if (mutation) requestKey(key);
    else if (!SUPPLIER_REQUEST_KEY.test(key)) invalid();
    headers.set('Idempotency-Key', key);
  }
  if (adminToken !== undefined) headers.set('Authorization', 'Bearer ' + adminToken);

  const deadline = AbortSignal.timeout(timeout);
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let response: Response | undefined;
  let retryAfter: number | null = null;
  try {
    response = await fetch(ROOT + path, {
      method: json === undefined ? 'GET' : 'POST',
      body: json,
      headers,
      mode: 'same-origin',
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      signal: requestSignal,
    });
    retryAfter = retryDelay(response.headers.get('Retry-After'));
    const data: unknown = await response.json().catch((error: unknown) => {
      if (error instanceof SyntaxError) return null;
      throw error;
    });
    if (!response.ok) {
      const details = record(data) ? data : {};
      throw new PartnerApiError(identifier(details.error) ?? identifier(details.code) ?? 'request_failed',
        response.status, retryAfter, mutation && response.status >= 500, identifier(details.reason),
        identifiers(details.warnings), identifiers(details.missing));
    }
    if (!record(data)) throw new PartnerApiError('invalid_response', response.status, retryAfter, mutation);
    return { status: response.status, data: data as T, retryAfter };
  } catch (error) {
    if (error instanceof PartnerApiError) throw error;
    if (signal?.aborted && !mutation) signal.throwIfAborted();
    const code = signal?.aborted ? 'request_aborted' : deadline.aborted ? 'request_timeout' : 'network_error';
    throw new PartnerApiError(code, response?.status, retryAfter, mutation);
  }
}

function admin(options: PartnerAdminOptions): string {
  const token = options.adminToken?.trim();
  if (!token || /\s/.test(token)) throw new PartnerApiError('admin_token_required');
  return token;
}

interface StripeAttempt {
  attemptRef: string;
  params: {
    paymentIntentId: string;
    publishableKey: string;
    clientSecret: string;
    expiresAt: number;
    serverTime: number;
    serverElapsed: number;
  };
}

const verifying = new Set<string>();

/** Call from a buyer action after loading Stripe.js. Reconcile the same activation ID after each attempt. */
async function verifyStripe(
  id: string,
  { signal, Stripe = (globalThis as typeof globalThis & { Stripe?: PartnerStripeFactory }).Stripe }:
    PartnerOptions & { Stripe?: PartnerStripeFactory } = {},
): Promise<PartnerResponse<PartnerStripeResult>> {
  const path = activationPath(id) + '/stripe';
  if (typeof Stripe !== 'function') throw new PartnerApiError('stripe_unavailable');
  if (verifying.has(id)) throw new PartnerApiError('verification_in_progress');
  verifying.add(id);
  try {
    const requestedAt = performance.now();
    const { data: { params, attemptRef } } = await request<StripeAttempt>(path, { signal, timeout: 35_000 });
    if (!attemptRef || typeof attemptRef !== 'string' || !params ||
      typeof params.paymentIntentId !== 'string' || !params.paymentIntentId.startsWith('pi_') ||
      typeof params.publishableKey !== 'string' || !/^pk_(test|live)_/.test(params.publishableKey) ||
      typeof params.clientSecret !== 'string' || !params.clientSecret.startsWith(params.paymentIntentId + '_secret_') ||
      !Number.isFinite(params.expiresAt) || !Number.isFinite(params.serverTime) ||
      !Number.isFinite(params.serverElapsed) || params.serverElapsed < 0) {
      throw new PartnerApiError('invalid_response');
    }

    // Use the server clock and a monotonic clock for time spent in transit and in the challenge.
    const challengeTime = Math.min(params.expiresAt - params.serverTime, 180_000);
    const expires = requestedAt + Math.min(params.serverElapsed, performance.now() - requestedAt) + challengeTime;
    function checkAttempt(): void {
      signal?.throwIfAborted();
      if (challengeTime <= 0 || performance.now() >= expires) throw new PartnerApiError('verification_expired');
    }

    checkAttempt();
    let result;
    try {
      result = await Stripe(params.publishableKey).handleNextAction({ clientSecret: params.clientSecret });
    } catch {
      throw new PartnerApiError('stripe_action_failed');
    }
    checkAttempt();
    if (result.error || result.paymentIntent?.id !== params.paymentIntentId) {
      throw new PartnerApiError('stripe_action_failed');
    }
    const completed = await request<PartnerStripeResult>(path + '/complete', {
      body: { attemptRef }, signal, timeout: 35_000, maxBytes: 1024, mutation: true,
    });
    if (typeof completed.data.granted !== 'boolean') {
      throw new PartnerApiError('invalid_response', completed.status, completed.retryAfter, true);
    }
    return completed;
  } finally {
    verifying.delete(id);
  }
}

const ACCOUNT_LIMIT = 2_097_152;

async function history({ limit, cursor, ...options }: PartnerAdminOptions & { limit?: number; cursor?: string } = {}) {
  const query = new URLSearchParams();
  if (limit !== undefined) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) invalid();
    query.set('limit', String(limit));
  }
  if (cursor !== undefined) {
    if (!cursor) invalid();
    query.set('cursor', cursor);
  }
  return request<PartnerHistory>('/activations' + (query.size ? '?' + query : ''), {
    signal: options.signal, adminToken: admin(options),
  });
}

async function queryActivations(input: PartnerQuery, options: PartnerAdminOptions = {}) {
  if ((input.ids === undefined) === (input.request_keys === undefined)) invalid();
  const values = input.ids ?? input.request_keys;
  if (!Array.isArray(values) || values.length < 1 || values.length > 100) invalid();
  for (const value of values) {
    if (input.ids !== undefined) activationPath(value);
    else if (typeof value !== 'string' || !SUPPLIER_REQUEST_KEY.test(value)) invalid();
  }
  const body = input.ids !== undefined ? { ids: input.ids } : { request_keys: input.request_keys };
  return request<{ items: (PartnerActivation | null)[] }>('/activations/query', {
    signal: options.signal, adminToken: admin(options), body,
  });
}

export const partnerApi = {
  ping: (options?: PartnerOptions) => request<{ ok: boolean }>('/ping', options),
  plans: (options?: PartnerOptions) => request<{ plans: PartnerPlan[] }>('/plans', options),
  preview: async (code: string, options?: PartnerOptions) =>
    request<PartnerPreview>('/cdk/preview', { ...options, body: { code: codeValue(code) } }),
  preflight: async (input: PartnerAccountInput, options?: PartnerOptions) => {
    const result = await request<PartnerPreflight>('/account/preflight', {
      ...options, body: accountBody(input), timeout: 70_000, maxBytes: ACCOUNT_LIMIT,
    });
    if (!validPartnerPreflight(result.data)) throw new PartnerApiError('invalid_response', result.status, result.retryAfter);
    return result;
  },
  recoverSubscription: async (input: PartnerAccountInput, key: string, options?: PartnerOptions) =>
    request<{ status: 'cleared' | 'pending' }>('/account/recover-subscription', {
      ...options, body: accountBody(input), key, timeout: 60_000, maxBytes: ACCOUNT_LIMIT, mutation: true,
    }),
  create: async (input: PartnerCreateInput, key: string, options?: PartnerOptions) =>
    request<PartnerActivation>('/activations', {
      ...options, body: { ...accountBody(input), quote_id: input.quote_id }, key,
      timeout: 140_000, maxBytes: ACCOUNT_LIMIT, mutation: true,
    }),
  status: async (id: string, options?: PartnerOptions) =>
    request<PartnerActivation>(activationPath(id), options),
  byRequest: (key: string, options?: PartnerOptions) =>
    request<PartnerActivation>('/activations/by-request', { ...options, key }),
  byCode: async (code: string, options?: PartnerOptions) =>
    request<PartnerActivation>('/activations/by-code', { ...options, body: { code: codeValue(code) } }),
  history,
  query: queryActivations,
  invoice: async (id: string, options?: PartnerOptions): Promise<PartnerResponse<PartnerInvoice>> => {
    const result = await request<PartnerInvoice>(activationPath(id) + '/invoice', options);
    if (result.data.id !== id || !partnerInvoiceLink(result.data.invoice_url)) {
      throw new PartnerApiError('invalid_response', result.status, result.retryAfter);
    }
    return result;
  },
  retry: async (id: string, input: PartnerAccountInput, key: string, options?: PartnerOptions) =>
    request<PartnerActivation>(activationPath(id) + '/retry', {
      ...options, body: accountBody(input), key, timeout: 140_000, maxBytes: ACCOUNT_LIMIT, mutation: true,
    }),
  verifyStripe,
};

export async function partnerActivationStorageKey(code: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code.trim()));
  return 'partner:activation:' + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}
