export type Cloud0301OrderStatus = 'processing' | 'completed' | 'returned' | 'failed';
export type Cloud0301ProgressStatus = 'done' | 'active' | 'pending' | 'ended';

export interface Cloud0301Progress {
  step: string;
  status: Cloud0301ProgressStatus;
  at: string | null;
}

export interface Cloud0301Order {
  order_id: string;
  client_order_id: string;
  plan: string;
  status: Cloud0301OrderStatus;
  reason_code: string;
  message: string;
  cdk_returned: boolean;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
  progress: Cloud0301Progress[];
}

export interface Cloud0301Verification {
  cdk_code: string;
  valid: boolean;
  plan: string;
  status: 'active' | 'used' | 'disabled' | 'expired' | 'not_found';
  reason_code: string;
  expires_at: string;
  message: string;
  order?: Cloud0301Order;
  client_order_id?: string;
  uncertain?: boolean;
}

export interface Cloud0301Capacity {
  available: boolean;
  paused: boolean;
  plans: Record<string, 'ok' | 'low' | 'out'>;
}

export interface Cloud0301Ping { ok: boolean; server_time: string; }
export interface Cloud0301CreateResult { order: Cloud0301Order; duplicate: boolean; }
export interface Cloud0301OrderResult { order: Cloud0301Order; }
export interface Cloud0301BatchResult { orders: Cloud0301Order[]; not_found: string[]; }
export interface Cloud0301CreateInput {
  cdk_code: string;
  session: string | Record<string, unknown>;
  client_order_id?: string;
  new_attempt?: boolean;
}
export interface Cloud0301BatchInput {
  order_ids?: string[];
  client_order_ids?: string[];
  cdk_codes: string[];
}
export interface Cloud0301ErrorPayload {
  code: string;
  message: string;
  uncertain?: boolean;
  client_order_id?: string;
}

export function isCloud0301Terminal(status: string): boolean {
  return status === 'completed' || status === 'returned' || status === 'failed';
}

export function canRetryCloud0301Order(order: Cloud0301Order): boolean {
  return (order.status === 'returned' || order.status === 'failed') && order.cdk_returned;
}

export function parseCloud0301Session(value: string): { session: string; email: string } {
  const session = value.trim();
  let parsed: unknown;
  try { parsed = JSON.parse(session); }
  catch { throw new Error('Вставьте JSON сеанса ChatGPT из /api/auth/session.'); }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Сеанс должен содержать JSON-объект.');
  const data = parsed as Record<string, unknown>;
  if (typeof data.accessToken !== 'string' || !data.accessToken.trim()) throw new Error('В сеансе отсутствует accessToken.');
  const user = data.user !== null && typeof data.user === 'object' && !Array.isArray(data.user) ? data.user as Record<string, unknown> : {};
  return { session, email: typeof user.email === 'string' ? user.email : typeof data.email === 'string' ? data.email : '' };
}
