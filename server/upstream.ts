/** Read the decoded response with a hard byte budget, including chunked responses. */
export async function readUpstreamJson(response: globalThis.Response, maxBytes = 1024 * 1024): Promise<unknown> {
  if (!response.body) throw new Error('Empty upstream response');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > maxBytes) throw new Error('Upstream response exceeds byte limit');
      chunks.push(next.value);
    }
    return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')) as unknown;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Normalize HTTP-date retry hints into seconds so every client can respect them. */
export function upstreamRetryAfter(response: globalThis.Response): string | null {
  const value = response.headers.get('Retry-After');
  if (!value || value.length > 64) return null;
  if (/^\d{1,10}$/.test(value)) return value;
  if (!/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value)) return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? String(Math.max(0, Math.ceil((timestamp - Date.now()) / 1000))) : null;
}

export function upstreamRequestId(response: globalThis.Response): string | null {
  const value = response.headers.get('X-Request-ID');
  return value && /^[\da-f]{32}$/i.test(value) ? value : null;
}
