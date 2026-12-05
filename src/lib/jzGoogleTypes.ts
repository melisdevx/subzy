export interface JzGoogleOperation {
  kind: 'redeem' | 'recycle' | 'cancel-queue';
  phase: 'pending' | 'uncertain' | 'confirmation_required' | 'succeeded' | 'rejected';
  updatedAt: string;
  accountId?: string;
}

export interface JzGoogleOperationStatus {
  operation: JzGoogleOperation | null;
  uncertain: boolean;
}

export interface JzGoogleVerification {
  valid: boolean;
  status: number;
  statusDesc: string;
  productId?: string;
  message?: string;
  operation?: JzGoogleOperation | null;
  uncertain?: boolean;
}

export interface JzGoogleInventory {
  available?: number;
  plusAvailable: number;
  proliteAvailable?: number;
  proAvailable?: number;
  queued?: number;
  plusQueued?: number;
  proliteQueued?: number;
  proQueued?: number;
  todayConsumed?: number;
  maintenance: boolean;
}

export interface JzGoogleCardDetail {
  key: string;
  /** Unknown supplier states remain visible and never authorize redemption. */
  state: string;
  channel?: string;
  plan_type?: string;
  email?: string | null;
  account_id?: string | null;
  used_at?: string | null;
}

export interface JzGoogleBatchStatus {
  cardKey: string;
  valid: boolean;
  status: number;
  statusDesc: string;
  usedTime?: string | null;
  externalEmail?: string | null;
}

export interface JzGoogleRedeemInput {
  cardKey: string;
  accountSession: string;
  confirmOverride?: boolean;
}

export interface JzGoogleRedeemResult {
  success: true;
  message?: string;
  recordId?: number;
  expiresDate?: string | null;
}

export interface JzGoogleRecycleResult { newCardKey: string; }
export interface JzGoogleCancelQueueResult { cancelled: true; }

/** Only public, noncredential error details are retained. */
export interface JzGoogleErrorData {
  success?: boolean;
  requireConfirm?: boolean;
  currentPlan?: string;
  queued?: boolean;
  queuePosition?: number;
  productId?: string;
}

export interface JzGoogleErrorPayload {
  code?: number | string;
  message?: string;
  /** Bounded supplier explanation, screened separately from the localized message. */
  providerMessage?: string;
  uncertain?: boolean;
  data?: JzGoogleErrorData;
}

/** Session contents and submitted keys must never become public diagnostics. */
export function jzGoogleRequestSecrets(request?: object): string[] {
  if (!request) return [];
  const body = request as Record<string, unknown>;
  const secrets: string[] = [];
  const add = (value: unknown) => { if (typeof value === 'string' && value.length >= 4) secrets.push(value); };
  add(body.cardKey);
  for (const field of ['keys', 'cardKeys']) if (Array.isArray(body[field])) (body[field] as unknown[]).forEach(add);
  if (typeof body.accountSession !== 'string') return secrets;
  add(body.accountSession);
  const visit = (value: unknown, sensitive = false, depth = 0): void => {
    if (depth > 20) return;
    if (typeof value === 'string') { if (sensitive) add(value); return; }
    if (Array.isArray(value)) { value.forEach(item => visit(item, sensitive, depth + 1)); return; }
    if (!value || typeof value !== 'object') return;
    for (const [field, item] of Object.entries(value)) visit(item,
      sensitive || /token|secret|pass(?:word)?|session|auth|credential|cookie|api.?key/i.test(field), depth + 1);
  };
  try { visit(JSON.parse(body.accountSession)); } catch { /* A bare Account ID has no nested credentials. */ }
  return secrets;
}

/** Only short, plain supplier prose may cross the credential boundary. */
export function safeJzGoogleProviderMessage(value: unknown, secrets: readonly string[] = []): string | undefined {
  if (typeof value !== 'string' || value.length > 4096 || /[\x00-\x1f\x7f{}\[\]<>`\\]/.test(value)) return undefined;
  const clean = value.trim();
  if (!clean || !/\p{L}/u.test(clean)
    || /token|secret|password|credential|authorization|cookie|bearer|api.?key|access.?key|session.?json/i.test(clean)
    || /(?:^|[^A-Za-z0-9_+/=-])[A-Za-z0-9_+/=-]{32,}(?:$|[^A-Za-z0-9_+/=-])/.test(clean)
    || /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?\b/.test(clean)) return undefined;
  const lower = clean.toLowerCase();
  if (secrets.some(secret => lower.includes(secret.toLowerCase()) || lower.includes(encodeURIComponent(secret).toLowerCase()))) return undefined;
  return clean.slice(0, 500).trimEnd();
}

export interface JzGoogleAccount {
  accountSession: string;
  accountId: string;
  email: string;
  plan?: string;
}

const accountIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

export function parseJzGoogleAccount(value: string): JzGoogleAccount {
  const accountSession = value.trim();
  if (accountIdPattern.test(accountSession)) return { accountSession, accountId: accountSession, email: '' };
  let parsed: unknown;
  try { parsed = JSON.parse(accountSession); }
  catch { throw new Error('Вставьте Account ID в формате UUID строчными буквами или полный Session JSON.'); }
  if (!isRecord(parsed) || !isRecord(parsed.account) || typeof parsed.account.id !== 'string' || !accountIdPattern.test(parsed.account.id)) {
    throw new Error('В Session JSON требуется account.id в формате UUID строчными буквами.');
  }
  // user.id is a different identity and must never be used as the redemption target.
  const user = isRecord(parsed.user) ? parsed.user : {};
  const email = [user.email, parsed.account.email].find((item): item is string => typeof item === 'string' && item.trim().length > 0)?.trim() ?? '';
  const plan = typeof parsed.account.planType === 'string' && parsed.account.planType.trim() ? parsed.account.planType.trim() : undefined;
  return { accountSession, accountId: parsed.account.id, email, ...(plan === undefined ? {} : { plan }) };
}

export function parseJzGoogleKeys(value: string): string[] {
  const keys = [...new Set(value.split(/[\n,;]+/).map(key => key.trim()).filter(Boolean))];
  if (!keys.length || keys.length > 100) throw new Error('Введите от 1 до 100 уникальных ключей.');
  if (keys.some(key => key.length > 200 || /\s/.test(key))) throw new Error('Ключ должен быть не длиннее 200 символов и не содержать пробелов.');
  return keys;
}

export function jzGoogleProductName(product: string | undefined): string {
  if (product === 'oai.chatgpt.plus') return 'ChatGPT Plus';
  if (product === 'oai.chatgpt.prolite') return 'ChatGPT Pro 5x';
  if (product === 'oai.chatgpt.pro') return 'ChatGPT Pro 20x';
  return product || 'Тариф не указан';
}

export function jzGoogleStatusLabel(status: number): string {
  switch (status) {
    case -1: return 'Ключ не найден';
    case 0: return 'Не использован';
    case 1: return 'Привязан или заблокирован';
    case 2: return 'Использован';
    case 3: return 'В исторической очереди';
    case 4: return 'Ошибка активации';
    default: return `Неизвестный статус (${status})`;
  }
}

export function jzGoogleStateLabel(state: string): string {
  switch (state) {
    case 'unused': return 'Не использован';
    case 'used': return 'Использован';
    case 'pending': return 'Ожидает уточнения';
    case 'unknown': return 'Состояние неизвестно';
    case 'not_found': return 'Ключ не найден';
    default: return `Неизвестное состояние (${state})`;
  }
}

/** The legacy endpoint returns UTC even when the trailing timezone is absent. */
export function jzGoogleUsedTime(value: string | null | undefined): string | null {
  if (!value) return null;
  const withTimezone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value) ? value : `${value}Z`;
  return Number.isFinite(Date.parse(withTimezone)) ? withTimezone : null;
}
