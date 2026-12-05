import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { jzGoogleApi, JzGoogleApiError, parseJzGoogleAccount } from '../lib/jzGoogleApi';
import type { JzGoogleCardDetail, JzGoogleInventory, JzGoogleOperation, JzGoogleVerification } from '../lib/jzGoogleTypes';
import { Alert, Button, Icon } from './ui';
import ChatgptBrowserNotice from './ChatgptBrowserNotice';
import JzGoogleAccountGuide from './JzGoogleAccountGuide';
import './JzGoogle.css';

interface Props { card: JzGoogleVerification; cardKey: string; onReset: () => void; active: boolean; }
type Prepared = ReturnType<typeof parseJzGoogleAccount>;
type AccountMode = 'session' | 'id';
interface Target { accountId: string; email: string; submittedAt: number; }
const PLUS = 'oai.chatgpt.plus';
const unsafePhase = (operation: JzGoogleOperation | null) => Boolean(operation && ['pending', 'uncertain', 'confirmation_required'].includes(operation.phase));
export const jzGoogleErrorText = (failure: unknown) => failure instanceof Error ? failure.message : 'Ответ не получен. Проверьте состояние позже.';

export function jzGoogleDate(value: string | null | undefined, utc = false): string {
  if (!value) return 'Не предоставлено';
  const input = utc && !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value) ? `${value}Z` : value;
  const date = new Date(input);
  if (!Number.isFinite(date.getTime())) return 'Некорректная дата от поставщика';
  if (!utc && !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)) return `${value} (часовой пояс не указан)`;
  return new Intl.DateTimeFormat('ru', { dateStyle: 'medium', timeStyle: 'medium', timeZoneName: undefined }).format(date)
    + ` (${Intl.DateTimeFormat().resolvedOptions().timeZone})`;
}

export function jzGoogleProduct(value: string | undefined): string {
  return value === PLUS ? 'ChatGPT Plus' : value === 'oai.chatgpt.prolite' ? 'ChatGPT Pro 5x' : value === 'oai.chatgpt.pro' ? 'ChatGPT Pro 20x' : value ? `Неизвестный тариф: ${value}` : 'Тариф не предоставлен';
}

export function jzGoogleState(value: string): string {
  const labels: Record<string, string> = { unused: 'Не использован', used: 'Использован', pending: 'Ожидает уточнения', unknown: 'Состояние неизвестно', not_found: 'Не найден' };
  return Object.hasOwn(labels, value) ? labels[value] : `Неизвестное состояние: ${value || 'не предоставлено'}`;
}

export function jzGoogleStatus(value: number): string {
  const labels: Record<number, string> = { [-1]: 'Не найден или уничтожен', 0: 'Не использован', 1: 'Привязан или заблокирован', 2: 'Использован', 3: 'Историческая очередь', 4: 'Активация завершилась ошибкой' };
  return labels[value] || `Неизвестный статус: ${value}`;
}

export function JzGoogleDetails({ detail }: { detail: JzGoogleCardDetail }) {
  return <article className="jz-google__detail">
    <div className="jz-google__status-line"><span className={`jz-google__badge${detail.state === 'used' ? ' jz-google__badge--success' : detail.state === 'unused' ? '' : ' jz-google__badge--warning'}`}>{jzGoogleState(detail.state)}</span><span>{jzGoogleProduct(detail.plan_type)}</span></div>
    <dl className="summary-list">
      <div><dt>Ключ</dt><dd className="code">{detail.key}</dd></div>
      <div><dt>Канал</dt><dd>{detail.channel === 'local' ? 'JZ Google (local)' : detail.channel || 'Не предоставлен'}</dd></div>
      <div><dt>Account ID / сервисный ID</dt><dd className="code">{detail.account_id || 'Не записан'}</dd></div>
      <div><dt>Email</dt><dd>{detail.email || 'Не записан'}</dd></div>
      <div><dt>Время использования</dt><dd>{jzGoogleDate(detail.used_at)}</dd></div>
    </dl>
    {detail.state === 'pending' ? <p className="field-hint">Это может быть привязка, блокировка или историческая очередь. Повторная активация по этому состоянию недоступна.</p> : null}
  </article>;
}

export function JzGoogleInventoryStatus({ inventory, loading, onRefresh, disabled = false }: { inventory: JzGoogleInventory | null; loading: boolean; onRefresh: () => void; disabled?: boolean }) {
  const count = inventory?.plusAvailable;
  const known = typeof count === 'number' && Number.isFinite(count) && count >= 0;
  const mode = inventory?.maintenance === true ? 'maintenance' : !known ? 'unknown' : count === 0 ? 'empty' : count < 50 ? 'low' : 'high';
  const label = { maintenance: 'Техническое обслуживание', unknown: 'Временно недоступно', empty: 'Нет в наличии', low: 'Запас ограничен', high: 'В наличии' }[mode];
  return <div className="jz-google__inventory">
    <p className={`jz-google__stock jz-google__stock--${mode}`} role="status"><span aria-hidden="true" />{loading && !inventory ? 'Проверяем наличие…' : label}</p>
    <Button type="button" variant="ghost" aria-label="Наличие" title="Обновить наличие" loading={loading} disabled={disabled} onClick={onRefresh}><Icon name="refresh" /></Button>
  </div>;
}

function matchingResult(detail: JzGoogleCardDetail | null, target: Target | null): { matched: boolean; text: string } | null {
  if (!detail || detail.state !== 'used' || !target) return null;
  if (detail.channel !== 'local' || detail.plan_type !== PLUS) return { matched: false, text: 'Использование относится к другому или неизвестному каналу / тарифу. Успех этой активации не подтверждён.' };
  if (!detail.account_id || detail.account_id !== target.accountId) return { matched: false, text: 'Сервисный ID отсутствует или отличается от подтверждённого Account ID. Успех этой активации не подтверждён.' };
  if (target.email && (!detail.email || detail.email.toLowerCase() !== target.email.toLowerCase())) return { matched: false, text: 'Email отсутствует или отличается от email подтверждённой сессии. Успех этой активации не подтверждён.' };
  if (!detail.used_at || !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(detail.used_at)) return { matched: false, text: 'Время использования с часовым поясом не предоставлено. Нельзя связать использование с этой попыткой.' };
  const used = new Date(detail.used_at).getTime();
  if (!Number.isFinite(used) || used < target.submittedAt - 5000 || used > Date.now() + 60_000) return { matched: false, text: 'Время использования не соответствует этой попытке. Проверьте сведения у продавца.' };
  return { matched: true, text: 'Запрос состояния подтвердил использование для указанного Account ID, email (если он был в сессии) и времени этой попытки.' };
}

export default function JzGoogleWorkspace({ card, cardKey, onReset, active }: Props) {
  const id = useId();
  const [verification, setVerification] = useState(card);
  const [detail, setDetail] = useState<JzGoogleCardDetail | null>(null);
  const [inventory, setInventory] = useState<JzGoogleInventory | null>(null);
  const [operation, setOperation] = useState<JzGoogleOperation | null>(card.operation ?? null);
  const [uncertain, setUncertain] = useState(card.uncertain === true);
  const [restoring, setRestoring] = useState(true);
  const [mode, setMode] = useState<AccountMode>('session');
  const [source, setSource] = useState('');
  const [prepared, setPrepared] = useState<Prepared | null>(null);
  const [target, setTarget] = useState<Target | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [override, setOverride] = useState(false);
  const [overrideConfirmed, setOverrideConfirmed] = useState(false);
  const [currentPlan, setCurrentPlan] = useState('');
  const [success, setSuccess] = useState(false);
  const [recordId, setRecordId] = useState<number | undefined>();
  const [expiresDate, setExpiresDate] = useState<string | null | undefined>();
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [stockLoading, setStockLoading] = useState(false);
  const [visible, setVisible] = useState(!document.hidden);
  const [error, setError] = useState('');
  const [fieldError, setFieldError] = useState('');
  const [notice, setNotice] = useState('');
  const [retryUntil, setRetryUntil] = useState(0);
  const [now, setNow] = useState(Date.now());
  const mounted = useRef(true);
  const busyRef = useRef(false);
  const readRef = useRef(false);
  const readSequence = useRef(0);
  const revision = useRef(0);
  const retryAt = useRef(0);
  const stockReadAt = useRef(0);
  const stockSequence = useRef(0);
  const submittedTarget = useRef<Target | null>(null);
  const operationBeforeSubmit = useRef<JzGoogleOperation | null>(null);
  const initializedKey = useRef(cardKey);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const accountRef = useRef<HTMLTextAreaElement | HTMLInputElement>(null);
  const guideRef = useRef<HTMLElement>(null);
  const mobileGuideRef = useRef<HTMLDetailsElement>(null);
  const wasPrepared = useRef(false);

  const rememberError = useCallback((failure: unknown) => {
    setError(jzGoogleErrorText(failure));
    if (failure instanceof JzGoogleApiError && (failure.retryAfter !== null || failure.status === 429)) {
      retryAt.current = Math.max(retryAt.current, Date.now() + (failure.retryAfter ?? 60) * 1000);
      setRetryUntil(retryAt.current); setNow(Date.now());
    }
  }, []);

  const refreshInventory = useCallback(async () => {
    if (!active || busyRef.current || Date.now() < retryAt.current || Date.now() - stockReadAt.current < 30_000) return;
    stockReadAt.current = Date.now(); setStockLoading(true);
    const stockId = ++stockSequence.current;
    const version = revision.current;
    try { const result = await jzGoogleApi.inventory(); if (mounted.current && version === revision.current) setInventory(result); }
    catch (failure) { if (mounted.current && version === revision.current) { setInventory(null); rememberError(failure); } }
    finally { if (mounted.current && stockId === stockSequence.current) setStockLoading(false); }
  }, [active, rememberError]);

  const refresh = useCallback(async (signal?: AbortSignal, quiet = false) => {
    if (!active || busyRef.current || readRef.current || Date.now() < retryAt.current) return;
    readRef.current = true;
    const readId = ++readSequence.current;
    const version = revision.current;
    setRefreshing(true); if (!quiet) setError('');
    const results = await Promise.allSettled([jzGoogleApi.operationStatus(cardKey, signal), jzGoogleApi.query([cardKey], signal), jzGoogleApi.verify(cardKey, signal)]);
    if (!mounted.current || signal?.aborted || version !== revision.current || readId !== readSequence.current) {
      if (readId === readSequence.current) { readRef.current = false; if (mounted.current) setRefreshing(false); }
      return;
    }
    const [state, details, verified] = results;
    const recoveredRejection = state.status === 'fulfilled' && state.value.uncertain === false
      && state.value.operation?.kind === 'redeem' && state.value.operation.phase === 'rejected'
      && state.value.operation.accountId === submittedTarget.current?.accountId
      && state.value.operation.updatedAt !== operationBeforeSubmit.current?.updatedAt
      && verified.status === 'fulfilled' && verified.value.valid && verified.value.status === 0 && verified.value.productId === PLUS;
    if (state.status === 'fulfilled') {
      setOperation(state.value.operation);
      const recoveredSuccess = state.value.operation?.kind === 'redeem' && state.value.operation.phase === 'succeeded';
      // A persisted success is definitive; an unused card or absent attempt is not.
      setUncertain(previous => recoveredSuccess || recoveredRejection ? false : previous || state.value.uncertain);
      if (recoveredSuccess) setSuccess(true);
    } else rememberError(state.reason);
    if (details.status === 'fulfilled') setDetail(details.value.find(item => item.key.toUpperCase() === cardKey.toUpperCase()) ?? null);
    else rememberError(details.reason);
    if (verified.status === 'fulfilled') { setVerification(verified.value); if (verified.value.uncertain && !recoveredRejection && !(state.status === 'fulfilled' && state.value.operation?.kind === 'redeem' && state.value.operation.phase === 'succeeded')) setUncertain(true); }
    else rememberError(verified.reason);
    if (results.every(result => result.status === 'fulfilled')) { setError(''); if (!quiet) setNotice('Состояние ключа и исходного запроса обновлено.'); }
    readRef.current = false; setRefreshing(false);
    // A failed local recovery check must never enable a new mutation.
    setRestoring(state.status !== 'fulfilled' || verified.status !== 'fulfilled');
  }, [active, cardKey, rememberError]);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; revision.current += 1; };
  }, []);
  useEffect(() => {
    if (initializedKey.current === cardKey) return;
    initializedKey.current = cardKey; revision.current += 1;
    setVerification(card); setOperation(card.operation ?? null); setUncertain(card.uncertain === true); setDetail(null); setMode('session'); setSource(''); setPrepared(null); setTarget(null); setConfirmed(false); setOverride(false); setOverrideConfirmed(false); setSuccess(false); setRecordId(undefined); setExpiresDate(undefined); setRestoring(true); setError(''); setNotice('');
  }, [cardKey, card]);
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    void refresh(controller.signal, true); void refreshInventory();
    return () => {
      controller.abort();
      // Release this read before navigation starts a replacement; stale completions own no state.
      readSequence.current += 1; readRef.current = false;
      if (mounted.current) setRefreshing(false);
    };
  }, [active, refresh, refreshInventory]);
  useEffect(() => { const change = () => setVisible(!document.hidden); document.addEventListener('visibilitychange', change); return () => document.removeEventListener('visibilitychange', change); }, []);
  useEffect(() => { if (!active || retryUntil <= Date.now()) { setNow(Date.now()); return; } const timer = window.setInterval(() => setNow(Date.now()), 1000); return () => window.clearInterval(timer); }, [active, retryUntil > now]);
  const pending = !success && (uncertain || operation?.phase === 'pending' || operation?.phase === 'uncertain' || detail?.state === 'pending' || verification.status === 3);
  useEffect(() => {
    if (!active || !visible || !pending || busy) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => { await refresh(controller.signal, true); if (!controller.signal.aborted) timer = setTimeout(poll, Math.max(20_000, retryAt.current - Date.now())); };
    timer = setTimeout(poll, Math.max(20_000, retryAt.current - Date.now()));
    return () => { controller.abort(); clearTimeout(timer); };
  }, [active, visible, pending, busy, refresh]);

  const remaining = Math.max(0, Math.ceil((retryUntil - now) / 1000));
  const inventoryReady = typeof inventory?.plusAvailable === 'number' && inventory.plusAvailable > 0 && inventory.maintenance === false;
  const safeKey = verification.valid === true && verification.status === 0 && verification.productId === PLUS;
  const locked = busy || uncertain || unsafePhase(operation) || pending;
  const ready = active && !restoring && !busy && !refreshing && remaining === 0 && !uncertain && !success && safeKey && inventoryReady && (!operation || operation.phase === 'rejected');
  const match = matchingResult(detail, target);
  const showRecoveryAction = pending || restoring || success || !safeKey || operation !== null;
  useEffect(() => {
    if (!active) return;
    if (prepared && !wasPrepared.current) headingRef.current?.focus();
    else if (!prepared && wasPrepared.current && !success && !pending) accountRef.current?.focus();
    wasPrepared.current = prepared !== null;
  }, [active, prepared !== null, success, pending]);

  function prepare(event: FormEvent) {
    event.preventDefault(); if (!ready || busyRef.current) return;
    setFieldError(''); setError('');
    try {
      const parsed = parseJzGoogleAccount(source);
      if (mode === 'session' && parsed.accountSession === parsed.accountId) throw new Error('Вставьте полный Session JSON со страницы сессии, а не Account ID или отдельный accessToken.');
      if (mode === 'id' && source.trim() !== parsed.accountId) throw new Error('В режиме Account ID вставьте только account.id — UUID строчными буквами.');
      setPrepared(parsed); setSource(''); setConfirmed(false); setError('');
    }
    catch (failure) { setFieldError(jzGoogleErrorText(failure)); accountRef.current?.focus(); }
  }

  async function submit(confirmOverride = false) {
    if (!active || !prepared || busyRef.current || readRef.current || Date.now() < retryAt.current) return;
    if (confirmOverride ? !override || !overrideConfirmed || uncertain || operation?.phase !== 'confirmation_required' : !ready || !confirmed) return;
    const input = prepared;
    busyRef.current = true; revision.current += 1;
    const submittedAt = confirmOverride ? target?.submittedAt ?? Date.now() : Date.now();
    submittedTarget.current = { accountId: input.accountId, email: input.email || '', submittedAt };
    operationBeforeSubmit.current = operation;
    setTarget(submittedTarget.current);
    setBusy(true); setError(''); setNotice(''); setRefreshing(false); setSource('');
    setOperation({ kind: 'redeem', phase: 'pending', accountId: input.accountId, updatedAt: new Date().toISOString() });
    try {
      const result = await jzGoogleApi.redeem({ cardKey, accountSession: input.accountSession, ...(confirmOverride ? { confirmOverride: true } : {}) });
      if (!mounted.current) return;
      setSuccess(true); setUncertain(false); setOverride(false); setPrepared(null); setConfirmed(false); setOverrideConfirmed(false);
      setRecordId(result.recordId); setExpiresDate(result.expiresDate);
      setOperation({ kind: 'redeem', phase: 'succeeded', accountId: input.accountId, updatedAt: new Date().toISOString() });
    } catch (failure) {
      if (!mounted.current) return;
      rememberError(failure);
      const data = failure instanceof JzGoogleApiError && failure.data && typeof failure.data === 'object' ? failure.data as Record<string, unknown> : null;
      if (failure instanceof JzGoogleApiError && Number(failure.code) === 60804 && data?.requireConfirm === true && !failure.uncertain) {
        setOverride(true); setOverrideConfirmed(false); setCurrentPlan(typeof data.currentPlan === 'string' ? data.currentPlan : 'не предоставлен');
        setOperation({ kind: 'redeem', phase: 'confirmation_required', accountId: input.accountId, updatedAt: new Date().toISOString() });
      } else {
        const ambiguous = !(failure instanceof JzGoogleApiError) || failure.uncertain || Number(failure.code) === 60801 || Number(failure.code) === 60805 || Number(failure.code) === 60806;
        setPrepared(null); setConfirmed(false); setOverride(false); setOverrideConfirmed(false);
        setUncertain(ambiguous);
        setOperation({ kind: 'redeem', phase: ambiguous ? 'uncertain' : 'rejected', accountId: input.accountId, updatedAt: new Date().toISOString() });
        // Every unsuccessful submission is checked before any further user action.
        setRestoring(true);
      }
    } finally { busyRef.current = false; if (mounted.current) setBusy(false); }
  }

  useEffect(() => { if (active && restoring && !busy && !refreshing && Date.now() >= retryAt.current) void refresh(undefined, true); }, [active, restoring, busy, refresh, remaining === 0]);

  function changeMode(nextMode: AccountMode) {
    setMode(nextMode); setSource(''); setPrepared(null); setConfirmed(false); setError(''); setFieldError('');
  }

  function showAccountGuide() {
    if (guideRef.current?.getClientRects().length) {
      guideRef.current.focus();
      guideRef.current.scrollIntoView({ block: 'nearest' });
    } else if (mobileGuideRef.current) {
      mobileGuideRef.current.open = true;
      mobileGuideRef.current.querySelector('summary')?.focus();
      mobileGuideRef.current.scrollIntoView({ block: 'nearest' });
    }
  }

  return <section className="jz-google jz-google__workspace" aria-busy={busy || restoring || undefined} aria-labelledby={`${id}-heading`}>
    <ChatgptBrowserNotice variant="compact" />
    <div className="jz-google__workspace-grid">
      <aside ref={guideRef} className="card-panel jz-google__guide-desktop" id={`${id}-guide`} tabIndex={-1} aria-labelledby={`${id}-guide-heading`}>
        <h3 id={`${id}-guide-heading`}>Как получить данные</h3>
        <p>Три коротких шага.</p>
        <JzGoogleAccountGuide mode={mode} />
      </aside>
      <div className="card-panel jz-google__activation-card">
        <div className="jz-google__form-header">
          <h2 id={`${id}-heading`} ref={headingRef} tabIndex={-1} aria-live="polite" aria-atomic="true">{success || match?.matched ? 'Активация подтверждена' : override ? 'Подтвердите существующую подписку' : pending ? 'Проверяем исходную активацию' : prepared ? 'Проверьте целевой аккаунт' : 'Активировать ChatGPT Plus'}</h2>
          <Button type="button" variant="ghost" className="jz-google__change-key" disabled={!active || locked || restoring} onClick={() => { setSource(''); setPrepared(null); onReset(); }}>Другой ключ</Button>
        </div>
        <p className="jz-google__subline">{success || match?.matched ? 'Результат активации и сведения о подписке.' : pending ? 'Дождитесь результата исходного запроса.' : prepared ? 'Проверьте данные перед отправкой.' : 'Укажите аккаунт, на котором нужна подписка.'}</p>
        <div className="jz-google__product-summary">
          <div className="jz-google__product-meta"><strong>{jzGoogleProduct(verification.productId)}</strong><span className="jz-google__masked-key">Ключ •••• {cardKey.slice(-4)}</span></div>
          <JzGoogleInventoryStatus inventory={inventory} loading={stockLoading} disabled={!active || busy || remaining > 0} onRefresh={() => void refreshInventory()} />
        </div>
        {error ? <Alert tone="error">{error}</Alert> : null}
        {notice ? <Alert tone="info">{notice}</Alert> : null}
        {remaining > 0 ? <Alert tone="warning">Поставщик ограничил частоту запросов. Следующая проверка через {remaining} сек.</Alert> : null}
        {restoring ? <p className="field-hint" role="status">Проверяем сохранённое состояние исходного запроса…</p> : null}
        {success ? <Alert tone="success">Поставщик подтвердил успешную активацию.{recordId !== undefined ? <p>Номер записи для поддержки: <span className="code">{recordId}</span></p> : null}<p>Срок подписки: {jzGoogleDate(expiresDate)}</p></Alert> : null}
        {uncertain ? <Alert tone="warning">Результат отправки ещё не определён. Доступна только проверка исходного запроса. Даже ответ «Не использован» не разрешает повторную активацию, смену аккаунта или замену ключа. При длительном ожидании обратитесь к продавцу.</Alert> : null}
        {operation && operation.kind !== 'redeem' && unsafePhase(operation) ? <Alert tone="warning">Для этого ключа уже выполняется {operation.kind === 'recycle' ? 'замена' : 'отмена исторической очереди'}. Дождитесь подтверждения через инструменты ключа.</Alert> : null}
        {match ? <Alert tone={match.matched ? 'success' : 'warning'}>{match.text}</Alert> : detail?.state === 'used' && !success ? <Alert tone="warning">Ключ использован. Сведения о ключе не подтверждают принадлежность к новой попытке: проверьте Account ID, email и время.</Alert> : null}
        {target ? <p className="field-hint">Подтверждённый Account ID: <span className="code">{target.accountId}</span>{target.email ? <> · {target.email}</> : null}</p> : operation?.kind === 'redeem' && operation.accountId ? <p className="field-hint">Подтверждённый Account ID: <span className="code">{operation.accountId}</span></p> : null}
        {!safeKey && !success ? <Alert tone="warning">{jzGoogleStatus(verification.status)}. {verification.message || ''}{verification.productId !== PLUS ? <> Этот вход активирует только ChatGPT Plus. {jzGoogleProduct(verification.productId)}.</> : null}</Alert> : null}
        {!success && inventory?.maintenance === true ? <Alert tone="warning">Поставщик приостановил новые активации на время технических работ.</Alert> : !success && inventory?.plusAvailable === 0 ? <Alert tone="warning">Нет свободных ресурсов для активации. Дождитесь пополнения.</Alert> : null}
        <details ref={mobileGuideRef} className="jz-google__guide-mobile" id={`${id}-mobile-guide`}>
          <summary>Как получить данные</summary>
          <JzGoogleAccountGuide mode={mode} />
        </details>
        <div hidden={success || pending || (!safeKey && !override) || (unsafePhase(operation) && !override)}>
          <form className="stack jz-google__account-form" onSubmit={prepare} hidden={Boolean(prepared)}>
            <fieldset className="jz-google__mode-picker" role="radiogroup">
              <legend>Способ активации</legend>
              <div className="jz-google__mode-options">
                <label className={`jz-google__mode-option${mode === 'session' ? ' jz-google__mode-option--selected' : ''}`}>
                  <input type="radio" name={`${id}-mode`} value="session" aria-label="Session JSON" checked={mode === 'session'} disabled={!ready} onChange={() => changeMode('session')} />
                  <span>Session JSON</span><span className="jz-google__recommended">Рекомендуем</span>
                </label>
                <label className={`jz-google__mode-option${mode === 'id' ? ' jz-google__mode-option--selected' : ''}`}>
                  <input type="radio" name={`${id}-mode`} value="id" aria-label="Account ID" checked={mode === 'id'} disabled={!ready} onChange={() => changeMode('id')} />
                  <span>Account ID</span>
                </label>
              </div>
            </fieldset>
            <div className="jz-google__field-heading">
              <label htmlFor={`${id}-account`}>{mode === 'session' ? 'Полный Session JSON' : 'Account ID'}</label>
              <button className="jz-google__help-link" type="button" aria-controls={`${id}-guide ${id}-mobile-guide`} onClick={showAccountGuide}>Где взять? <Icon name="help" size={14} /></button>
            </div>
            {mode === 'session' ? <textarea ref={node => { accountRef.current = node; }} id={`${id}-account`} className="textarea code jz-google__session-input" rows={5} autoComplete="off" autoCapitalize="none" spellCheck={false} value={source} onChange={event => { setSource(event.target.value); setFieldError(''); }} maxLength={1_048_576} disabled={!ready} aria-invalid={fieldError ? true : undefined} aria-describedby={`${id}-account-hint ${id}-privacy${fieldError ? ` ${id}-account-error` : ''}`} placeholder="Вставьте весь JSON со страницы сессии" /> : <input ref={node => { accountRef.current = node; }} id={`${id}-account`} className="input code jz-google__account-input" type="text" autoComplete="off" autoCapitalize="none" spellCheck={false} value={source} onChange={event => { setSource(event.target.value); setFieldError(''); }} maxLength={1_048_576} disabled={!ready} aria-invalid={fieldError ? true : undefined} aria-describedby={`${id}-account-hint ${id}-privacy${fieldError ? ` ${id}-account-error` : ''}`} placeholder="Вставьте полный Account ID" />}
            {fieldError ? <p id={`${id}-account-error`} className="jz-google__field-error" role="alert">{fieldError}</p> : null}
            <p className="jz-google__field-hint" id={`${id}-account-hint`}>{mode === 'session' ? 'Вставьте весь текст JSON целиком, а не отдельный accessToken.' : <>На странице сессии найдите блок <code>account</code>, затем <code>id</code>; скопируйте значение без кавычек. Это <code>account.id</code>, не <code>user.id</code>.</>}</p>
            {mode === 'id' ? <><a className="jz-google__help-link" href="https://chatgpt.com/api/auth/session" target="_blank" rel="noopener noreferrer">Открыть страницу сессии <Icon name="external" size={14} /></a><p className="jz-google__mode-note"><Icon name="info" size={18} /><span>Текущая подписка в этом режиме не проверяется.</span></p></> : null}
            <Button type="submit" className="jz-google__continue" disabled={!ready || !source.trim()}>Продолжить <Icon name="arrow" /></Button>
            <p className="jz-google__privacy" id={`${id}-privacy`}><Icon name="lock" size={14} />Данные используются только для этой активации.</p>
          </form>
          <div className="stack jz-google__confirmation" hidden={!prepared}>
            <dl className="summary-list"><div><dt>Тариф</dt><dd>ChatGPT Plus</dd></div><div><dt>Целевой Account ID</dt><dd className="code">{prepared?.accountId}</dd></div><div><dt>Email из сессии</dt><dd>{prepared?.email || (mode === 'id' ? 'Не предоставлен (режим Account ID)' : 'Не указан в Session JSON')}</dd></div></dl>
            {override ? <><Alert tone="warning">Поставщик запросил подтверждение подписки: {currentPlan}. Подтверждение не гарантирует продление или сложение срока подписок. Будут отправлены тот же ключ и те же данные аккаунта.</Alert><label className="jz-google__checkbox"><input type="checkbox" checked={overrideConfirmed} disabled={!active || busy} onChange={event => setOverrideConfirmed(event.target.checked)} /><span>Я понимаю предупреждение и разрешаю активацию поверх существующей подписки для этого аккаунта.</span></label><Button type="button" loading={busy} disabled={!active || !overrideConfirmed || uncertain || remaining > 0 || refreshing} onClick={() => void submit(true)}>Подтвердить существующую подписку и отправить</Button></> : <><label className="jz-google__checkbox"><input type="checkbox" checked={confirmed} disabled={!ready} onChange={event => setConfirmed(event.target.checked)} /><span>Подтверждаю Account ID и активацию ChatGPT Plus для этого аккаунта.</span></label><div className="form-actions"><Button type="button" loading={busy} disabled={!ready || !confirmed} onClick={() => void submit()}><Icon name="arrow" /> Активировать Plus</Button><Button type="button" variant="secondary" disabled={busy || unsafePhase(operation)} onClick={() => { setPrepared(null); setConfirmed(false); }}>Изменить аккаунт</Button></div></>}
          </div>
        </div>
        {operation?.phase === 'confirmation_required' && !prepared ? <Alert tone="warning">Исходная попытка требует подтверждения существующей подписки. Данные сессии больше недоступны на этой странице; повторная отправка с другими данными запрещена. Обратитесь к продавцу.</Alert> : null}
        {showRecoveryAction ? <div className="form-actions jz-google__recovery-actions"><Button type="button" variant="secondary" loading={refreshing} disabled={!active || busy || remaining > 0} onClick={() => void refresh()}><Icon name="refresh" /> Проверить состояние</Button></div> : null}
        <details className="jz-google__state-details">
          <summary>Сведения о ключе и состоянии</summary>
          <div className="jz-google__state-content">
            {detail ? <JzGoogleDetails detail={detail} /> : !restoring ? <p className="field-hint">Поставщик пока не вернул подробности этого ключа.</p> : null}
            <p className="field-hint">Наличие не резервируется. Окончательный результат сообщает поставщик.</p>
            {typeof inventory?.plusQueued === 'number' ? <p className="field-hint">В исторической очереди Plus: {inventory.plusQueued}</p> : null}
            {typeof inventory?.todayConsumed === 'number' ? <p className="field-hint">Активировано сегодня: {inventory.todayConsumed}</p> : null}
            {!showRecoveryAction ? <div className="form-actions"><Button type="button" variant="secondary" loading={refreshing} disabled={!active || busy || remaining > 0} onClick={() => void refresh()}><Icon name="refresh" /> Проверить состояние</Button></div> : null}
          </div>
        </details>
      </div>
    </div>
  </section>;
}
