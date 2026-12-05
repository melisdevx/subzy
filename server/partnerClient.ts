import { readUpstreamJson, upstreamRetryAfter } from './upstream.js';

type ClientOptions = {
  origin?: string;
  apiKey?: string;
  apiSecret?: string;
  upstreamFetch?: typeof fetch;
  shutdownSignal?: AbortSignal;
};

type CallOptions = { body?: unknown; key?: string; timeout?: number };
type PartnerResult = { status: number; payload: Record<string, unknown>; retryAfter: string | null };

const prefix = '/api/v1/partner';
const kib = 1024;
const maxResponseBytes = 1024 * kib;
const activationRoute = /^\/activations\/[0-9a-f]{32}(?:\/(stripe|stripe\/complete|invoice|retry))?$/;
const postRoutes = new Map([
  ['/activations', { maxBytes: 2048 * kib, timeout: 130_000 }],
  ['/account/preflight', { maxBytes: 2048 * kib, timeout: 65_000 }],
  ['/account/recover-subscription', { maxBytes: 2048 * kib, timeout: 55_000 }],
  ['/cdk/preview', { maxBytes: 16 * kib, timeout: 20_000 }],
  ['/activations/by-code', { maxBytes: 16 * kib, timeout: 20_000 }],
  ['/activations/query', { maxBytes: 16 * kib, timeout: 20_000 }],
]);

function httpsOrigin(value: string | undefined): string | null {
  if (!value || !/^https:\/\/[^/?#\\\s@]+\/?$/i.test(value)) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function requestRoute(path: string, hasBody: boolean) {
  const relative = path.startsWith(prefix + '/') ? path.slice(prefix.length) : path;
  if (!relative.startsWith('/') || /[^!-~]|[#\\]/.test(relative)) {
    throw new Error('Invalid partner endpoint');
  }

  const queryIndex = relative.indexOf('?');
  const pathname = queryIndex === -1 ? relative : relative.slice(0, queryIndex);
  const activation = activationRoute.exec(pathname);
  const action = activation?.[1];
  const post = pathname === '/activations' && !hasBody ? undefined : postRoutes.get(pathname);
  const write = post ??
    (action === 'retry' ? postRoutes.get('/activations') : undefined) ??
    (action === 'stripe/complete' ? { maxBytes: kib, timeout: 25_000 } : undefined);
  const read = pathname === '/ping' || pathname === '/plans' ||
    pathname === '/activations' || pathname === '/activations/by-request' || activation !== null;

  if ((!write && !read) || Boolean(write) !== hasBody ||
      (queryIndex !== -1 && (pathname !== '/activations' || hasBody))) {
    throw new Error('Invalid partner endpoint or request body');
  }

  const timeout = write?.timeout ?? (action === 'stripe' ? 25_000 : pathname === '/ping' ? 10_000 : 20_000);
  return { relative, write, timeout };
}

/** Server-side transport for the supplier's partner API. */
export class PartnerClient {
  readonly configured: boolean;
  readonly #origin: string | null;
  readonly #headers: Headers | null;
  readonly #fetch: typeof fetch;
  readonly #shutdownSignal?: AbortSignal;

  constructor({ origin, apiKey, apiSecret, upstreamFetch = fetch, shutdownSignal }: ClientOptions) {
    this.#origin = httpsOrigin(origin);
    this.#headers = null;
    if (apiKey && apiSecret && !/[^!-~]/.test(apiKey) && !/[^!-~]/.test(apiSecret)) {
      this.#headers = new Headers({ Accept: 'application/json', 'X-API-Key': apiKey, 'X-API-Secret': apiSecret });
    }
    this.configured = Boolean(this.#origin && this.#headers);
    this.#fetch = upstreamFetch;
    this.#shutdownSignal = shutdownSignal;
  }

  /**
   * Accepts paths relative to /api/v1/partner or paths including that prefix.
   * A body selects creation on /activations. Omit it to list activation history.
   * Timeout overrides are in milliseconds.
   */
  async call(path: string, options: CallOptions = {}): Promise<PartnerResult> {
    if (!this.#origin || !this.#headers) throw new Error('Partner API is not configured');
    const route = requestRoute(path, options.body !== undefined);
    const timeout = options.timeout ?? route.timeout;
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 2_147_483_647) {
      throw new Error('Invalid partner request timeout');
    }

    const headers = new Headers(this.#headers);
    if (options.key !== undefined) {
      if (typeof options.key !== 'string' || options.key.length < 16 || options.key.length > 80 || /[^A-Za-z0-9_-]/.test(options.key)) {
        throw new Error('Invalid partner idempotency key');
      }
      headers.set('Idempotency-Key', options.key);
    }

    let body: string | undefined;
    if (route.write) {
      try {
        body = JSON.stringify(options.body);
      } catch {
        throw new Error('Invalid partner request JSON');
      }
      if (body === undefined) throw new Error('Invalid partner request JSON');
      if (Buffer.byteLength(body) > route.write.maxBytes) throw new Error('Partner request exceeds byte limit');
      headers.set('Content-Type', 'application/json');
    }

    if (this.#shutdownSignal?.aborted) throw new Error('Partner request cancelled');
    const controller = new AbortController();
    let rejectAbort!: (error: Error) => void;
    const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
    const abort = (message: string) => {
      rejectAbort(new Error(message));
      controller.abort();
    };
    const shutdown = () => abort('Partner request cancelled');
    this.#shutdownSignal?.addEventListener('abort', shutdown, { once: true });
    const timer = setTimeout(() => abort('Partner request timed out'), timeout);

    try {
      return await Promise.race([
        this.#request(this.#origin + prefix + route.relative, headers, body, controller.signal),
        aborted,
      ]);
    } finally {
      clearTimeout(timer);
      this.#shutdownSignal?.removeEventListener('abort', shutdown);
    }
  }

  async #request(url: string, headers: Headers, body: string | undefined, signal: AbortSignal): Promise<PartnerResult> {
    let response: Response;
    try {
      response = await this.#fetch(url, {
        method: body === undefined ? 'GET' : 'POST',
        headers,
        body,
        redirect: 'error',
        cache: 'no-store',
        signal,
      });
    } catch {
      throw new Error('Partner request failed');
    }

    if (signal.aborted || response.redirected || (response.status >= 300 && response.status < 400)) {
      void response.body?.cancel().catch(() => {});
      throw new Error('Unexpected partner response');
    }

    const retryAfter = upstreamRetryAfter(response);
    let payload: unknown;
    try {
      payload = await readUpstreamJson(response, maxResponseBytes);
    } catch {
      if (!response.ok) return { status: response.status, payload: {}, retryAfter };
      throw new Error('Invalid partner response JSON');
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      if (!response.ok) return { status: response.status, payload: {}, retryAfter };
      throw new Error('Invalid partner response JSON');
    }
    return { status: response.status, payload: payload as Record<string, unknown>, retryAfter };
  }
}
