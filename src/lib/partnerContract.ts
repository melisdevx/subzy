const invoiceDomains = ['stripe.com', 'openai.com', 'chatgpt.com'];
const currencyPattern = /^[A-Z]{3}$/;
export const partnerQuoteIdPattern = /^[1-9]\d{0,11}\.[a-f0-9]{64}$/;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function partnerInvoiceLink(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  // Match Zovo's HTTPS host rules before URL normalizes an explicit default port or a hostname.
  const host = /^https:\/\/([a-z0-9.-]+)(?=[/?#]|$)/i.exec(value)?.[1]?.toLowerCase();
  if (!host || !invoiceDomains.some(domain => host === domain || host.endsWith('.' + domain))) return;
  try {
    const url = new URL(value);
    if (url.hostname === host) return url.href;
  } catch { /* The supplier returned a malformed URL. */ }
}

export function partnerDateTime(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    && Number.isFinite(Date.parse(value));
}

export function partnerCurrency(value: unknown): value is string {
  return typeof value === 'string' && currencyPattern.test(value);
}

export function partnerAmount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function validPartnerPreflight(value: unknown): boolean {
  if (!record(value) || value.eligible !== true || value.product !== 'gpt'
    || typeof value.plan !== 'string' || !/^[a-z0-9_]{1,80}$/.test(value.plan)
    || (value.upgrade_confirmation_required !== undefined && typeof value.upgrade_confirmation_required !== 'boolean')) return false;

  const { account, quote, warnings } = value;
  if (account !== undefined && (!record(account)
    || (account.current_plan !== undefined && typeof account.current_plan !== 'string')
    || (account.subscription_has_active !== undefined && typeof account.subscription_has_active !== 'boolean')
    || (account.subscription_will_renew !== undefined && typeof account.subscription_will_renew !== 'boolean'))) return false;
  if (quote !== undefined && (!record(quote) || !partnerAmount(quote.amount_minor) || quote.amount_minor === 0 || !partnerCurrency(quote.currency)
    || (quote.country !== undefined && (typeof quote.country !== 'string' || !/^[A-Z]{2}$/.test(quote.country)))
    || (quote.minor_unit_exponent !== undefined && (!partnerAmount(quote.minor_unit_exponent) || quote.minor_unit_exponent > 6))
    || ((quote.quote_id === undefined) !== (quote.expires_at === undefined))
    || (quote.quote_id !== undefined && (typeof quote.quote_id !== 'string' || !partnerQuoteIdPattern.test(quote.quote_id)
      || !partnerDateTime(quote.expires_at))))) return false;
  return warnings === undefined || (Array.isArray(warnings) && warnings.every(warning => record(warning)
    && typeof warning.code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(warning.code)
    && Array.isArray(warning.missing) && warning.missing.every(field => typeof field === 'string' && /^[A-Za-z0-9_.]{1,80}$/.test(field))));
}
