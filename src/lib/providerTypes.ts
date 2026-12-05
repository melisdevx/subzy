import type { CardCheckResult, Vendor } from './types';
import type { ExchangeVerification } from './exchangeTypes';
import type { Cloud0301Verification } from './cloud0301Types';
import type { JzGoogleVerification } from './jzGoogleTypes';

export type RedeemApp = 'gpt' | 'claude' | 'claude_s' | 'grok';
export type RedeemServiceLevel = 'normal' | 'unstable' | 'abnormal' | 'unknown';

export interface RedeemCard {
  cdkey: string;
  gift_name: string;
  app: RedeemApp;
  service_product?: string;
  use_status: number;
  status_code?: string;
  status_hint?: string;
  account: string;
  completed_at: string;
  in_cooldown?: boolean;
  cooldown_remaining?: number;
}

export interface PartnerCard { available: boolean; product?: string; plan?: string }

export type ResolvedCard =
  | { provider: 'partner'; vendor: 'chatgpt'; card: PartnerCard }
  | { provider: 'rainbow'; vendor: Vendor | null; card: CardCheckResult }
  | { provider: 'redeemgpt'; vendor: Vendor; card: RedeemCard }
  | { provider: 'exchange'; vendor: 'chatgpt'; card: ExchangeVerification }
  | { provider: 'cloud0301'; vendor: 'chatgpt'; card: Cloud0301Verification }
  | { provider: 'jzgoogle'; vendor: 'chatgpt'; card: JzGoogleVerification };

export interface RedeemEnvelope<T> {
  success: boolean;
  code?: string;
  msg: string;
  data: T | string;
  requestId?: string;
}

export type RedeemActivationInput =
  | { session_info: string; uid?: never; force?: 1 }
  | { uid: string; session_info?: never; force?: never };

export interface RedeemActivationResult extends Partial<RedeemCard> {
  eligible_at?: string;
}

export interface RedeemRefreshResult {
  status_code?: string;
  cdkey?: string;
  uid?: string;
  retry_after?: number;
  replayed?: boolean;
  replayed_at?: number;
  note?: string;
  account_info?: { uid: string; created_at: string };
  uid_mismatch?: boolean;
  submitted_uid?: string;
  redeemed_uid?: string;
}

export interface RedeemSubscriptionResult {
  status_code?: string;
  verify_result: [true, [string, string, string]] | [false, string];
  user_id: string;
}

export function isData<T>(data: T | string): data is T {
  return data !== null && typeof data === 'object' && !Array.isArray(data);
}

export function redeemStatus(card: RedeemCard): string {
  if (card.in_cooldown || card.status_code === 'activation.cooldown') return 'activation.cooldown';
  if (card.status_code) return card.status_code;
  return ({ 0: 'activation.ready', '-1': 'activation.processing', 1: 'activation.completed', '-9': 'stock.out_of_stock', '-999': 'cdk.abnormal', '-1000': 'cdk.voided', '-1001': 'cdk.after_sale_processed', '-1002': 'cdk.exchanged' } as Record<string, string>)[card.use_status] ?? 'cdk.abnormal';
}

export function canActivate(card: RedeemCard): boolean {
  return card.use_status === 0 && redeemStatus(card) === 'activation.ready';
}

export function needsPolling(card: RedeemCard): boolean {
  return card.use_status === -1 || redeemStatus(card) === 'activation.processing' || redeemStatus(card) === 'activation.cooldown';
}
