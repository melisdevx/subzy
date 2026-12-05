export type Vendor = 'claude' | 'chatgpt' | 'grok';

export interface ApiEnvelope<T> {
  code: number;
  msg: string;
  data: T;
}

export interface PublicConfig {
  configured: boolean;
  providers?: {
    rainbow: { configured: boolean };
    redeemgpt: { configured: boolean };
    exchange?: { configured: boolean; batchConfigured: boolean };
    cloud0301?: { configured: boolean };
    jzgoogle?: { configured: boolean };
    partner?: { configured: boolean };
  };
  clientVersion: string | null;
}

export interface InventoryItem {
  name: string;
  level: 'high' | 'low' | 'none';
  count: number;
}

export interface CardCheckResult {
  status_text: string;
  available: boolean;
  plan: string;
  task_id: string | null;
}

export interface CardRecord {
  card_key: string;
  vendor: Vendor | null;
  alias: string | null;
  specified_account: string | null;
  used_account_identifier: string | null;
  status: 0 | 1 | 2;
  status_text: string;
  available: boolean;
  used_at: string | null;
}

export type AccountCredential =
  | { id: string; access_token?: never }
  | { access_token: string; id?: never };

export interface AccountInspection {
  id: string;
  identifier: string;
  plan?: string;
  inspection_key: string;
}

export type TaskStatus = 'queued' | 'processing' | 'completed' | 'failed';

export interface Task {
  id: string;
  status: TaskStatus;
  status_text: string | null;
  plan: string;
  queue_position?: number | null;
}

export interface RepairResult {
  status_text: string;
  result: unknown;
}

export interface InventoryRequest {
  vendor: Vendor;
}

export interface CheckCardRequest {
  card_key: string;
  vendor?: Vendor;
}

export interface BatchQueryRequest {
  card_keys: string[];
}

export interface AccountQueryRequest {
  account: string;
}

export interface DisableCardRequest {
  card_key: string;
}

export interface CreateTaskRequest {
  vendor: Vendor;
  card_key: string;
  inspection_key: string;
}

export interface QueryTaskRequest {
  task_id: string;
}

export interface RepairTaskRequest {
  vendor: 'claude';
  task_id: string;
  card_key: string;
  credential: string;
}
