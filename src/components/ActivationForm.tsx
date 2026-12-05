import { partnerActivationStorageKey } from '../lib/partnerApi';
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { api, ApiError } from '../lib/api';
import type { AccountInspection, CardCheckResult, Task } from '../lib/types';
import type { PartnerCard, RedeemCard } from '../lib/providerTypes';
import type { ExchangeVerification } from '../lib/exchangeTypes';
import type { Cloud0301Verification } from '../lib/cloud0301Types';
import type { JzGoogleVerification } from '../lib/jzGoogleTypes';
import { confirmRedeemCard, getRedeemOperationRevision } from '../lib/providerApi';
import { isUuid, normalizeCardKey } from '../lib/validation';
import { Alert, Button, Icon } from './ui';
import { RobotMascot } from './RobotMascot';
import { TelegramLinks } from './TelegramLinks';
import ClaudeAccountField from './ClaudeAccountField';

interface Props {
  configured: boolean;
  onTask: (task: Task, cardKey: string) => void;
  onCardChecked: (card: CardCheckResult | null, cardKey: string) => void;
  onRedeemCardChecked: (card: RedeemCard, cardKey: string) => void;
  onExchangeCardChecked: (card: ExchangeVerification, cardKey: string) => void;
  onCloud0301CardChecked: (card: Cloud0301Verification, cardKey: string) => void;
  partnerConfigured?: boolean;
  onPartnerCardChecked?: (card: PartnerCard, key: string) => void;
  onJzGoogleCardChecked: (card: JzGoogleVerification, cardKey: string) => void;
}

export default function ActivationForm({ configured, onTask, onCardChecked, onRedeemCardChecked, onExchangeCardChecked, onCloud0301CardChecked, onJzGoogleCardChecked, onPartnerCardChecked, partnerConfigured }: Props) {
  const prefilledKey = useRef(new URLSearchParams(window.location.search).get('cdkey') ?? '');
  const autoChecked = useRef(false);
  const [key, setKey] = useState(prefilledKey.current);
  const [redeemChecked, setRedeemChecked] = useState(false);
  const [card, setCard] = useState<CardCheckResult | null>(null);
  const [accountId, setAccountId] = useState('');
  const [inspection, setInspection] = useState<AccountInspection | null>(null);
  const inspectedAt = useRef(0);
  const busyRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [uncertain, setUncertain] = useState(false);
  const retryUntil = useRef(0);
  const [retrySeconds, setRetrySeconds] = useState(0);

  useEffect(() => {
    if (!retrySeconds) return;
    const timer = window.setInterval(() => setRetrySeconds(Math.max(0, Math.ceil((retryUntil.current - Date.now()) / 1000))), 1000);
    return () => window.clearInterval(timer);
  }, [retrySeconds > 0]);

  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.has('cdkey')) {
      url.searchParams.delete('cdkey');
      window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
    }
  }, []);
  useEffect(() => {
    if (configured && prefilledKey.current && !autoChecked.current) {
      autoChecked.current = true;
      if (key === prefilledKey.current) void checkKey();
    }
  }, [configured]);

  async function checkKey(event?: FormEvent) {
    event?.preventDefault();
    if (busyRef.current || Date.now() < retryUntil.current) return;
    setError('');
    const opaqueKey = key.trim();
    if (!opaqueKey || new TextEncoder().encode(opaqueKey).length > (partnerConfigured ? 8192 : Infinity) || (!partnerConfigured && opaqueKey.length > 2048)) { setError('Вставьте полный ключ активации допустимой длины.'); return; }
    busyRef.current = true; setBusy(true);
    const redeemRevision = getRedeemOperationRevision(opaqueKey);
    try {
      if (partnerConfigured) {
        const saved = await partnerActivationStorageKey(opaqueKey)
          .then(storageKey => localStorage.getItem(storageKey)).catch(() => null);
        if (saved) {
          const entry = await new Response(saved).json().catch(() => null) as { orderId?: string; pending?: { key?: string }; plan?: string } | null;
          if (entry?.orderId || entry?.pending?.key) {
            setRedeemChecked(true);
            onPartnerCardChecked?.({ available: false, product: 'gpt', plan: entry.plan }, opaqueKey);
            return;
          }
        }
      }
      const resolved = await api.resolveCard(opaqueKey);
      if (resolved.provider === 'redeemgpt') {
        confirmRedeemCard(opaqueKey, redeemRevision);
        setRedeemChecked(true); onRedeemCardChecked(resolved.card, opaqueKey); return;
      }
      if (resolved.provider === 'exchange') {
        setRedeemChecked(true); onExchangeCardChecked(resolved.card, opaqueKey); return;
      }
      if (resolved.provider === 'cloud0301') {
        setRedeemChecked(true); onCloud0301CardChecked(resolved.card, opaqueKey); return;
      }
      if (resolved.provider === 'partner') {
        setRedeemChecked(true); onPartnerCardChecked?.(resolved.card, opaqueKey); return;
      }
      if (resolved.provider === 'jzgoogle') {
        setRedeemChecked(true); onJzGoogleCardChecked(resolved.card, opaqueKey); return;
      }
      const result = resolved.card;
      const normalized = normalizeCardKey(opaqueKey);
      setKey(normalized);
      if (!result.available && !result.task_id) throw new Error('Этот ключ недоступен для активации. Проверьте его в разделе инструментов.');
      setCard(result); setUncertain(false); onCardChecked(result, normalized);
    } catch (err) {
      if (err instanceof ApiError && err.retryAfter !== null) {
        retryUntil.current = Date.now() + err.retryAfter * 1000;
        setRetrySeconds(err.retryAfter);
      }
      setError(err instanceof Error ? err.message : 'Не удалось проверить ключ.');
    }
    finally { busyRef.current = false; setBusy(false); }
  }

  async function inspectAccount(event: FormEvent) {
    event.preventDefault();
    if (busyRef.current) return;
    setError('');
    if (!isUuid(accountId)) { setError('Введите UUID личного аккаунта Claude.'); return; }
    busyRef.current = true; setBusy(true);
    try {
      const result = await api.inspectAccount('claude', { id: accountId.trim().toLowerCase() });
      setAccountId(result.id); setInspection(result); inspectedAt.current = Date.now();
    } catch (err) { setError(err instanceof Error ? err.message : 'Не удалось проверить UUID.'); }
    finally { busyRef.current = false; setBusy(false); }
  }

  async function recoverAfterCreate() {
    setUncertain(true);
    try {
      const checked = await api.checkCard(key, 'claude');
      if (checked.task_id) {
        setCard(checked);
        onCardChecked(checked, key);
        setError('');
      } else {
        setError('Создание не подтверждено. Подождите немного и проверьте состояние ключа перед следующей попыткой.');
      }
    } catch {
      setError('Не удалось подтвердить создание. Проверьте состояние ключа перед следующей попыткой.');
    }
  }

  async function createTask() {
    if (!inspection || busyRef.current || uncertain || card?.task_id) return;
    if (Date.now() - inspectedAt.current >= 24 * 60 * 60 * 1000) {
      setInspection(null); setError('Проверка UUID истекла. Выполните её ещё раз.'); return;
    }
    busyRef.current = true; setBusy(true); setError('');
    try {
      const task = await api.createTask('claude', key, inspection.inspection_key);
      setInspection(null);
      onTask(task, key);
    } catch (err) {
      if (err instanceof ApiError && (err.uncertain || err.code === 11508)) {
        await recoverAfterCreate();
      } else {
        if (err instanceof ApiError && (err.code === 11509 || err.code === 11510)) setInspection(null);
        setError(err instanceof Error ? err.message : 'Не удалось создать активацию.');
      }
    } finally { busyRef.current = false; setBusy(false); }
  }

  function reset() { setCard(null); setInspection(null); setAccountId(''); setError(''); setUncertain(false); onCardChecked(null, ''); }

  if (redeemChecked) return null;

  if (!card) return (
    <div className="activation-entry">
      <div className="activation-entry-primary">
        <section className="card-panel entry-card">
          <div className="entry-body">
            <h2>Шаг 1: введите ключ активации</h2>
            <p className="muted">Вставьте в нижнее поле ключ который получили после оплаты</p>
            <form onSubmit={checkKey} noValidate>
              <label className="field" htmlFor="activation-key">
                <span><span className="required">*</span> Ключ активации</span>
                <input id="activation-key" className="input" value={key} onChange={e => setKey(e.target.value)} placeholder="Например: 550E8400-E29B-41D4-A716-446655440000" autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={partnerConfigured ? 8192 : 2048} required disabled={busy} />
              </label>
              {error ? <Alert tone="error">{error}</Alert> : null}
              {retrySeconds > 0 ? <p className="field-hint" role="status">Следующая проверка будет доступна через {retrySeconds} сек.</p> : null}
              <Button type="submit" loading={busy} disabled={!configured || retrySeconds > 0}>Продолжить <Icon name="arrow" /></Button>
            </form>
          </div>
        </section>
        <TelegramLinks />
      </div>
      <RobotMascot />
    </div>
  );

  if (card.task_id) return null;

  return <section className="card-panel activation-card"><div className="section-title"><h2>{inspection ? 'Шаг 3: подтвердите активацию' : 'Шаг 2: ваш аккаунт Claude'}</h2><button className="text-button" onClick={reset} disabled={busy || uncertain}><Icon name="back" size={14} /> Другой ключ</button></div><p className="muted">{inspection ? 'Проверьте данные перед зачислением подписки.' : 'Для активации нужен UUID вашего личного аккаунта.'}</p><Alert tone="success">Ключ доступен. Тариф: <strong>{card.plan}</strong></Alert>{error ? <Alert tone="error">{error}</Alert> : null}{inspection ? <><dl className="summary-list"><div><dt>Тариф</dt><dd>Claude {card.plan}</dd></div><div><dt>Ключ</dt><dd className="code">{key}</dd></div><div><dt>UUID аккаунта</dt><dd className="code">{inspection.id}</dd></div></dl><p className="field-hint">API проверяет формат UUID. Убедитесь, что он принадлежит нужному личному аккаунту.</p><div className="form-actions"><Button onClick={createTask} loading={busy} disabled={!configured || uncertain}><Icon name="arrow" /> Активировать подписку</Button><Button variant="secondary" onClick={() => setInspection(null)} disabled={busy || uncertain}>Изменить аккаунт</Button></div></> : <form onSubmit={inspectAccount} noValidate><ClaudeAccountField id="claude-account" value={accountId} onChange={e => setAccountId(e.target.value)} placeholder="550e8400-e29b-41d4-a716-446655440000" autoComplete="off" spellCheck={false} maxLength={64} required disabled={busy} /><Button type="submit" loading={busy} disabled={!configured}><Icon name="search" /> Проверить UUID</Button></form>}{uncertain ? <div className="stack"><Alert tone="warning">Повторное создание временно заблокировано: предыдущий запрос мог быть принят сервером.</Alert><Button variant="secondary" onClick={() => void checkKey()} loading={busy}><Icon name="refresh" /> Проверить состояние ключа</Button></div> : null}</section>;
}
