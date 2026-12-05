import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { cloud0301Api, Cloud0301ApiError, cloud0301OrderMessage, cloud0301PlanName, cloud0301ProgressName, cloud0301StatusLabel } from '../lib/cloud0301Api';
import { canRetryCloud0301Order, isCloud0301Terminal, parseCloud0301Session, type Cloud0301Order, type Cloud0301Verification } from '../lib/cloud0301Types';
import { Alert, Button, Icon } from './ui';
import ChatgptBrowserNotice from './ChatgptBrowserNotice';
import './Cloud0301.css';

interface Props { card: Cloud0301Verification; cardKey: string; onReset: () => void; active: boolean; }
interface Prepared { session: string; identity: string; }
const errorText = (failure: unknown) => failure instanceof Error ? failure.message : 'Не удалось получить ответ. Повторите проверку позже.';

function dateLabel(value: string | null): string {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? new Intl.DateTimeFormat('ru', { dateStyle: 'medium', timeStyle: 'short' }).format(date) : '—';
}

export function Cloud0301OrderDetails({ order }: { order: Cloud0301Order }) {
  return <div className="cloud0301__order">
    <div className="cloud0301__status-line"><span className={`cloud0301__badge cloud0301__badge--${isCloud0301Terminal(order.status) ? order.status : 'processing'}`}>{cloud0301StatusLabel(order.status)}</span><span>{cloud0301PlanName(order.plan)}</span></div>
    <Alert tone={order.status === 'completed' ? 'success' : order.status === 'processing' ? 'info' : 'warning'}>{cloud0301OrderMessage(order)}</Alert>
    <dl className="summary-list"><div><dt>Номер поставщика</dt><dd className="code">{order.order_id}</dd></div><div><dt>Номер заказа сайта</dt><dd className="code">{order.client_order_id}</dd></div><div><dt>Создан</dt><dd>{dateLabel(order.created_at)}</dd></div><div><dt>Обновлён</dt><dd>{dateLabel(order.updated_at)}</dd></div>{order.finished_at ? <div><dt>Завершён</dt><dd>{dateLabel(order.finished_at)}</dd></div> : null}<div><dt>Возврат ключа</dt><dd>{order.cdk_returned ? 'Подтверждён' : 'Не подтверждён'}</dd></div></dl>
    {order.reason_code ? <p className="field-hint">Код для поддержки: <span className="code">{order.reason_code}</span></p> : null}
    <ol className="cloud0301__progress" aria-label="Ход активации">{order.progress.map((step, index) => {
      const name = cloud0301ProgressName(step.step);
      if (!name) return null;
      return <li key={`${step.step}:${index}`} className={`cloud0301__step cloud0301__step--${step.status}`}><Icon name={step.status === 'done' ? 'check' : step.status === 'ended' ? 'warning' : 'clock'} /><span>{name}<small>{step.status === 'active' ? 'Выполняется' : step.status === 'ended' ? 'Не выполнено' : step.at ? dateLabel(step.at) : 'Ожидает'}</small></span></li>;
    })}</ol>
  </div>;
}

export default function Cloud0301Workspace({ card, cardKey, onReset, active }: Props) {
  const id = useId();
  const [verification, setVerification] = useState(card);
  const [currentOrder, setCurrentOrder] = useState<Cloud0301Order | null>(card.order ?? null);
  const [clientId, setClientId] = useState(card.client_order_id ?? card.order?.client_order_id ?? '');
  const [uncertain, setUncertain] = useState(card.uncertain === true);
  const [session, setSession] = useState('');
  const [prepared, setPrepared] = useState<Prepared | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [newAttempt, setNewAttempt] = useState(false);
  const [restoring, setRestoring] = useState(true);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [visible, setVisible] = useState(document.visibilityState !== 'hidden');
  const [error, setError] = useState('');
  const [sessionError, setSessionError] = useState<Cloud0301ApiError | null>(null);
  const [notice, setNotice] = useState('');
  const [retryUntil, setRetryUntil] = useState(0);
  const [now, setNow] = useState(Date.now());
  const mounted = useRef(true);
  const generation = useRef(0);
  const mutation = useRef(0);
  const busyRef = useRef(false);
  const retryAt = useRef(0);
  const initializedKey = useRef('');

  const clearCredential = useCallback(() => { setSession(''); setPrepared(null); setAcknowledged(false); }, []);
  const rememberError = useCallback((failure: unknown) => {
    setError(errorText(failure));
    setSessionError(failure instanceof Cloud0301ApiError && (failure.code === 'session_invalid' || failure.code === 'session_expired') ? failure : null);
    if (failure instanceof Cloud0301ApiError && failure.retryAfter !== null) {
      retryAt.current = Math.max(retryAt.current, Date.now() + failure.retryAfter * 1000);
      setRetryUntil(retryAt.current); setNow(Date.now());
    }
  }, []);

  const refresh = useCallback(async (signal?: AbortSignal, quiet = false) => {
    if (!active || busyRef.current || Date.now() < retryAt.current) return;
    const version = ++generation.current;
    const write = mutation.current;
    if (!quiet) { setRefreshing(true); setError(''); }
    try {
      const result = await cloud0301Api.verify(cardKey, signal);
      if (!mounted.current || signal?.aborted || version !== generation.current || write !== mutation.current) return;
      setVerification(result); setCurrentOrder(result.order ?? null);
      setClientId(result.client_order_id ?? result.order?.client_order_id ?? '');
      setUncertain(result.uncertain === true);
      if (result.order && !canRetryCloud0301Order(result.order)) { setNewAttempt(false); clearCredential(); }
      if (!result.valid && !result.uncertain && !result.order) clearCredential();
      if (!quiet) setNotice(result.order ? 'Состояние заказа обновлено.' : result.uncertain ? 'Исходный запрос ещё проверяется.' : 'Состояние ключа обновлено.');
      setError('');
    } catch (failure) {
      if (!mounted.current || signal?.aborted || version !== generation.current || write !== mutation.current) return;
      rememberError(failure);
    } finally {
      if (mounted.current && version === generation.current && write === mutation.current) { setRestoring(false); setRefreshing(false); }
    }
  }, [active, cardKey, clearCredential, rememberError]);

  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    let resumeTimer: ReturnType<typeof setTimeout> | undefined;
    if (initializedKey.current !== cardKey) {
      initializedKey.current = cardKey;
      setVerification(card); setCurrentOrder(card.order ?? null); setClientId(card.client_order_id ?? card.order?.client_order_id ?? '');
      setUncertain(card.uncertain === true); setNewAttempt(false); clearCredential(); retryAt.current = 0; setRetryUntil(0);
    }
    setRestoring(active);
    const resume = () => {
      if (controller.signal.aborted) return;
      const remaining = retryAt.current - Date.now();
      if (remaining > 0 || busyRef.current) {
        resumeTimer = setTimeout(resume, remaining > 0 ? remaining : 100);
        return;
      }
      void refresh(controller.signal, true);
    };
    if (active) resume();
    return () => { mounted.current = false; generation.current += 1; controller.abort(); clearTimeout(resumeTimer); };
  }, [active, cardKey, card, clearCredential, refresh]);

  useEffect(() => {
    const change = () => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', change);
    return () => document.removeEventListener('visibilitychange', change);
  }, []);
  useEffect(() => { if (!active) clearCredential(); }, [active, clearCredential]);
  useEffect(() => {
    if (!retryUntil) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [retryUntil]);

  // Terminal snapshots still refresh, because the provider can correct or reopen a completed order.
  useEffect(() => {
    if (!active || !visible || busy || refreshing || restoring || (!currentOrder && !uncertain)) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const delay = currentOrder && isCloud0301Terminal(currentOrder.status) ? 30_000 : 15_000;
    const poll = async () => {
      await refresh(controller.signal, true);
      if (!controller.signal.aborted) timer = setTimeout(poll, Math.max(delay, retryAt.current - Date.now()));
    };
    timer = setTimeout(poll, Math.max(delay, retryAt.current - Date.now()));
    return () => { controller.abort(); clearTimeout(timer); };
  }, [active, visible, busy, refreshing, restoring, currentOrder?.status, Boolean(currentOrder), uncertain, refresh]);

  const retrySeconds = Math.max(0, Math.ceil((retryUntil - now) / 1000));
  const returned = currentOrder ? canRetryCloud0301Order(currentOrder) : false;
  const ready = active && !restoring && !refreshing && !busy && retrySeconds === 0
    && ((verification.valid && !currentOrder && !uncertain) || (uncertain && !currentOrder) || (newAttempt && returned));

  function prepare(event: FormEvent) {
    event.preventDefault();
    if (!ready || busyRef.current) return;
    setError(''); setSessionError(null); setAcknowledged(false);
    try {
      const parsed = parseCloud0301Session(session);
      const data = JSON.parse(parsed.session) as Record<string, unknown>;
      const user = data.user !== null && typeof data.user === 'object' && !Array.isArray(data.user) ? data.user as Record<string, unknown> : {};
      const uid = typeof user.id === 'string' ? user.id : typeof data.userId === 'string' ? data.userId : '';
      setPrepared({ session: parsed.session, identity: parsed.email.trim() || uid });
      setSession('');
    } catch (failure) { setError(errorText(failure)); }
  }

  async function submit() {
    if (!ready || !prepared || !acknowledged || busyRef.current || Date.now() < retryAt.current) return;
    busyRef.current = true; mutation.current += 1; generation.current += 1;
    const input = prepared.session;
    const creatingNewAttempt = newAttempt;
    clearCredential(); setBusy(true); setError(''); setNotice(''); setRefreshing(false);
    try {
      const result = await cloud0301Api.create({ cdk_code: cardKey, session: input,
        ...(clientId && !creatingNewAttempt ? { client_order_id: clientId } : {}), ...(creatingNewAttempt ? { new_attempt: true } : {}) });
      if (!mounted.current) return;
      setCurrentOrder(result.order); setClientId(result.order.client_order_id); setUncertain(false); setNewAttempt(false);
      setVerification(previous => ({ ...previous, valid: false, order: result.order }));
      setNotice(result.duplicate ? 'Восстановлен исходный заказ. Второй заказ не создан.' : 'Заказ принят. Его состояние обновляется автоматически.');
    } catch (failure) {
      if (!mounted.current) return;
      rememberError(failure);
      if (!(failure instanceof Cloud0301ApiError) || failure.uncertain) {
        setUncertain(true); setNewAttempt(false);
        if (failure instanceof Cloud0301ApiError && failure.clientOrderId) setClientId(failure.clientOrderId);
      }
    } finally { busyRef.current = false; if (mounted.current) { setBusy(false); setRestoring(false); } }
  }

  function reset() { clearCredential(); onReset(); }

  return <section className="card-panel cloud0301 cloud0301__workspace" aria-busy={busy || restoring || undefined}>
    <div className="cloud0301__tools-heading"><span className="field-hint">АКТИВАЦИЯ CHATGPT</span><Button variant="ghost" onClick={reset} disabled={busy}><Icon name="back" /> Другой ключ</Button></div>
    <h2>{currentOrder && !newAttempt ? 'Состояние подписки' : prepared ? 'Подтвердите аккаунт и тариф' : 'Отправьте сессию ChatGPT'}</h2>
    <p className="muted">{cloud0301PlanName(verification.plan || currentOrder?.plan || '')}</p>
    <ChatgptBrowserNotice />
    {error ? <Alert tone="error">{error}{sessionError ? <p className="field-hint">Код для поддержки: <span className="code">{sessionError.code}</span><br />Статус ответа: HTTP {sessionError.status}{typeof sessionError.clientOrderId === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(sessionError.clientOrderId) ? <><br />Номер заказа сайта: <span className="code">{sessionError.clientOrderId}</span></> : null}</p> : null}</Alert> : null}
    {notice ? <Alert tone="info">{notice}</Alert> : null}
    {retrySeconds ? <Alert tone="warning">Повторная проверка доступна через {retrySeconds} сек.</Alert> : null}
    {restoring ? <p role="status" className="field-hint">Восстанавливаем исходный заказ…</p> : null}
    {currentOrder ? <Cloud0301OrderDetails order={currentOrder} /> : null}
    {uncertain ? <Alert tone="warning">Исходный запрос мог быть принят. Сначала обновите состояние. Повторная отправка использует тот же номер заказа.{clientId ? <span className="cloud0301__identity code">{clientId}</span> : null}</Alert> : null}
    {returned && !newAttempt && !uncertain ? <div className="stack"><Alert tone="info">Ключ возвращён. Перед новой попыткой сайт снова проверит состояние заказа и ключа.</Alert><Button variant="secondary" disabled={busy || restoring || refreshing || retrySeconds > 0} onClick={() => { clearCredential(); setNewAttempt(true); setNotice('Новая попытка создаст отдельный заказ только после подтверждения возврата ключа.'); }}>Подготовить новую попытку</Button></div> : null}
    {(currentOrder || uncertain || !verification.valid || (error && sessionError)) ? <Button variant="secondary" loading={refreshing} disabled={busy || restoring || retrySeconds > 0} onClick={() => void refresh()}><Icon name="refresh" /> Обновить состояние заказа и ключа</Button> : null}
    {(!currentOrder || newAttempt) && (verification.valid || uncertain || newAttempt) ? prepared ? <div className="stack cloud0301__confirmation">
      <dl className="summary-list"><div><dt>Тариф</dt><dd>{cloud0301PlanName(verification.plan)}</dd></div><div><dt>Аккаунт из сессии</dt><dd className="cloud0301__identity">{prepared.identity || 'Сессия не содержит email или ID'}</dd></div></dl>
      <p className="field-hint">Данные аккаунта прочитаны из вставленной сессии. При отправке поставщик проверит сессию и доступность тарифа.</p>
      <label className="cloud0301__checkbox"><input type="checkbox" checked={acknowledged} onChange={event => setAcknowledged(event.target.checked)} disabled={busy} /><span>{prepared.identity ? 'Подтверждаю аккаунт и тариф для активации.' : 'Я проверил аккаунт на chatgpt.com и подтверждаю, что эта сессия принадлежит нужному аккаунту и тариф выбран верно.'}</span></label>
      <div className="form-actions"><Button onClick={() => void submit()} loading={busy} disabled={!ready || !acknowledged}><Icon name="arrow" />{uncertain ? 'Повторить исходный запрос' : newAttempt ? 'Создать новую попытку' : 'Активировать подписку'}</Button><Button variant="secondary" onClick={() => { clearCredential(); setNewAttempt(false); }} disabled={busy}>Отменить</Button></div>
    </div> : <form className="stack" onSubmit={prepare}>
      <p>Войдите в нужный аккаунт ChatGPT, откройте <a href="https://chatgpt.com/api/auth/session?refresh=true&reason=token_expired" target="_blank" rel="noopener noreferrer">страницу свежей сессии</a> и скопируйте её JSON целиком.</p>
      <label htmlFor={`${id}-session`}>JSON сессии ChatGPT</label><textarea className="textarea" id={`${id}-session`} value={session} onChange={event => setSession(event.target.value)} placeholder={'{"accessToken":"…","user":{"email":"…"}}'} autoComplete="off" spellCheck={false} rows={5} maxLength={1_048_576} disabled={!ready} />
      <p className="field-hint">Сессия передаётся только для активации и очищается из формы перед отправкой.</p><Button type="submit" disabled={!ready || !session.trim()}><Icon name="check" /> Проверить и подтвердить</Button>
    </form> : !currentOrder && !restoring && !uncertain ? <Alert tone="warning">Ключ сейчас недоступен для активации. Обновите его состояние или обратитесь к продавцу.</Alert> : null}
  </section>;
}
