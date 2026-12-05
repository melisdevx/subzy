import { lookupMessage } from './messages';

export interface ExchangeChallenge {
  type: string;
  client_secret: string;
  publishable_key: string;
}

export interface ExchangeTask {
  task_id: string;
  cdk_code: string;
  plan_type: string;
  account_email: string;
  task_status: string;
  created_at: string;
  updated_at: string;
  completed_at?: string;
  failure_reason?: string;
  country?: string;
  challenge?: ExchangeChallenge;
}

export interface ExchangeVerification {
  valid: boolean;
  plan_type?: string;
  country?: string;
  pending?: boolean;
  cancellable?: boolean;
  code?: string;
  error?: string;
  task?: ExchangeTask;
}

export interface ExchangeCreateResult {
  task_id: string;
  status: string;
  message: string;
}

export interface ExchangeCancellation {
  ok: boolean;
  message?: string;
  plan_type?: string;
  code?: string;
  error?: string;
}

export interface ExchangeSubscriptionSummary {
  account_email: string;
  plan_type: string;
  subscription_plan: string;
  has_active_subscription: boolean;
  expires_at: string | null;
  renews_at: string | null;
  cancels_at: string | null;
  billing_currency: string;
  billing_period: string;
  purchase_origin_platform: string;
  will_renew: boolean;
  subscription_cancelled_detected: boolean;
}

export interface ExchangeSubscriptionResult {
  ok: boolean;
  summary?: ExchangeSubscriptionSummary;
  code?: string;
  error?: string;
}

export interface ExchangeAnnouncement { enabled: boolean; content: string; updated_at: string; }
export interface ExchangeHealth { status: string; message: string; }
export interface ExchangeQueueStatus { status: string; pending_count: number; at: string; }
export interface ExchangeBatchItem { cdk_code: string; session_json: string; ref?: string; }
export interface ExchangeBatchEntry {
  index: number;
  ref?: string;
  cdk_code: string;
  status: 'accepted' | 'rejected' | 'conflict';
  task_id?: string;
  task_status?: string;
  code?: string;
  error?: string;
}
export interface ExchangeBatchResult {
  batch_id: string;
  accepted: number;
  rejected: number;
  conflict: number;
  results: ExchangeBatchEntry[];
  replayed?: boolean;
}

export interface ExchangeErrorPayload {
  code?: string;
  error?: string;
  uncertain?: boolean;
  task_id?: string;
  status?: string;
  retry_after?: number;
  pending?: boolean;
  [key: string]: unknown;
}

export type ExchangePlanKind = 'subscription' | 'renewal' | 'credits' | 'unknown';

const names: Record<string, string> = {
  go: 'ChatGPT Go', plus: 'ChatGPT Plus', lite: 'ChatGPT Pro Lite', pro: 'ChatGPT Pro', max: 'ChatGPT Pro Max',
  '5x': 'ChatGPT Pro Lite', '20x': 'ChatGPT Pro', '10x': 'ChatGPT Pro', '50x': 'ChatGPT Pro Max', '25x': 'ChatGPT Pro Max',
};
const creditPlans = new Set(['c250', 'c500', 'c1000', 'c2000', 'c2500']);
const renewalPlans = new Map([
  ['rgo', 'go'], ['rplus', 'plus'], ['rlite', 'lite'], ['rpro', 'pro'], ['rmax', 'max'],
  ['r5x', 'lite'], ['r20x', 'pro'], ['r10x', 'pro'], ['r50x', 'max'], ['r25x', 'max'],
]);

export function describeExchangePlan(plan: string | undefined): { name: string; kind: ExchangePlanKind } {
  if (!plan) return { name: 'Тариф уточняется', kind: 'unknown' };
  if (creditPlans.has(plan)) return { name: `ChatGPT API — ${plan.slice(1)} единиц лимита`, kind: 'credits' };
  const renewal = renewalPlans.get(plan);
  if (renewal) return { name: `${names[renewal]} — автопродление`, kind: 'renewal' };
  const name = lookupMessage(names, plan);
  if (name) return { name, kind: 'subscription' };
  return { name: plan, kind: 'unknown' };
}

export function isExchangeTerminal(status: string): boolean {
  return status === 'completed' || status === 'failed';
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function parseExchangeSession(value: string): { session: string; email: string } {
  const session = value.trim();
  let parsed: unknown;
  try { parsed = JSON.parse(session); }
  catch { throw new Error('Вставьте полный JSON сеанса ChatGPT.'); }
  if (!record(parsed) || Object.keys(parsed).length === 0) throw new Error('Сеанс должен содержать полный JSON-объект.');
  const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
  if (!text(parsed.accessToken) && !text(parsed.access_token)) throw new Error('В Session JSON отсутствует accessToken (или access_token).');
  if (!text(parsed.sessionToken) && !text(parsed.session_token)) throw new Error('В Session JSON отсутствует sessionToken (или session_token). Добавьте полное значение cookie сеанса.');
  const candidates = [record(parsed.user) ? parsed.user.email : undefined, record(parsed.account) ? parsed.account.email : undefined, parsed.email];
  const email = candidates.find(text);
  if (!email) throw new Error('В Session JSON отсутствует email аккаунта (user.email, account.email или email).');
  // planType may be stale or absent; the supplier validates the current account during fulfillment.
  return { session, email: email.trim() };
}

export function parseExchangeCodes(value: string): string[] {
  const keys = [...new Set(value.split(/[\s,;]+/).map(key => key.trim()).filter(Boolean))];
  if (!keys.length || keys.length > 100) throw new Error('Введите от 1 до 100 уникальных ключей.');
  if (keys.some(key => key.length > 2048)) throw new Error('Ключ активации слишком длинный.');
  return keys;
}
