import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { exchangeApi, ExchangeApiError } from '../lib/exchangeApi';
import { lookupMessage } from '../lib/messages';
import { describeExchangePlan, isExchangeTerminal, parseExchangeSession, type ExchangeSubscriptionSummary, type ExchangeTask, type ExchangeVerification } from '../lib/exchangeTypes';
import ExchangeChallenge from './ExchangeChallenge';
import { Alert, Button, Icon } from './ui';
import ChatgptBrowserNotice from './ChatgptBrowserNotice';
import './ExchangeWorkspace.css';

interface Props { card: ExchangeVerification; cardKey: string; onReset: () => void; active: boolean; }
type PreparedSession = { session: string; email: string };

function errorMessage(error: unknown) { return error instanceof Error ? error.message : 'Не удалось получить ответ. Повторите проверку позже.'; }

function taskLabel(status: string) {
  return lookupMessage({ pending: 'В очереди', submitted: 'Выполняется', manual_review: 'На проверке у оператора', completed: 'Завершено', failed: 'Не выполнено' }, status) || 'Выполняется';
}

function displayDate(value?: string | null) {
  if (!value) return 'Не указано';
  // A local timestamp without a timezone is displayed as supplied, not reinterpreted as UTC.
  if (/^\d{4}-\d{2}-\d{2} /.test(value)) return value;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat('ru', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

export default function ExchangeWorkspace({ card: initialCard, cardKey, onReset, active }: Props) {
  const id = useId();
  const [verification, setVerification] = useState(initialCard);
  const [verifiedAt, setVerifiedAt] = useState(Date.now());
  const [now, setNow] = useState(Date.now());
  const [task, setTask] = useState<ExchangeTask | null>(initialCard.task ?? null);
  const [taskCheckedAt, setTaskCheckedAt] = useState(Date.now());
  const [session, setSession] = useState('');
  const [prepared, setPrepared] = useState<PreparedSession | null>(null);
  const [operation, setOperation] = useState<'submit' | 'cancel' | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [restoring, setRestoring] = useState(true);
  const [uncertain, setUncertain] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [cancelConfirm, setCancelConfirm] = useState(false);
  const [cancellationBlocked, setCancellationBlocked] = useState(false);
  const [retryUntil, setRetryUntil] = useState(0);
  const verificationRef = useRef(initialCard);
  const operationRef = useRef(false);
  const cancellationRead = useRef(false);
  const readVersion = useRef(0);
  const mutationVersion = useRef(0);
  const retryAfter = useRef(0);
  const mounted = useRef(true);

  const rememberError = useCallback((failure: unknown) => {
    setError(errorMessage(failure));
    if (failure instanceof ExchangeApiError && failure.retryAfter) {
      const delay = failure.retryAfter * 1000;
      retryAfter.current = delay;
      setRetryUntil(previous => Math.max(previous, Date.now() + delay));
      setNow(Date.now());
    }
  }, []);

  const applyVerification = useCallback((value: ExchangeVerification) => {
    verificationRef.current = value;
    setVerification(value);
    setVerifiedAt(Date.now());
    setNow(Date.now());
    if (!value.pending || !value.cancellable) setCancelConfirm(false);
    if (!value.valid) { setPrepared(null); setSession(''); }
  }, []);

  const refreshState = useCallback(async ({ signal, quiet = false, manual = false }: { signal?: AbortSignal; quiet?: boolean; manual?: boolean } = {}) => {
    const version = ++readVersion.current;
    const mutation = mutationVersion.current;
    if (!quiet) { setRefreshing(true); setError(''); }
    // Closing new submissions does not close lookup for an existing task. Never poll verify while closed.
    const verify = manual || verificationRef.current.code !== 'recharge_closed';
    const [lookupResult, verificationResult] = await Promise.allSettled([
      exchangeApi.lookupTask(cardKey, signal),
      verify ? exchangeApi.verify(cardKey, signal) : Promise.resolve(null),
    ]);
    if (!mounted.current) return;
    if (signal?.aborted || version !== readVersion.current || mutation !== mutationVersion.current) {
      if (!quiet && version === readVersion.current) setRefreshing(false);
      return;
    }
    let nextTask: ExchangeTask | null | undefined;
    let nextVerification: ExchangeVerification | null = null;
    const failures: unknown[] = [];
    if (lookupResult.status === 'fulfilled') nextTask = lookupResult.value;
    else if (lookupResult.reason instanceof ExchangeApiError && lookupResult.reason.status === 404 && lookupResult.reason.code !== 'cdk_replaced') nextTask = null;
    else failures.push(lookupResult.reason);
    if (verificationResult.status === 'fulfilled') nextVerification = verificationResult.value;
    else failures.push(verificationResult.reason);
    if (nextVerification) applyVerification(nextVerification);
    if (nextTask !== undefined) {
      setTask(nextTask);
      setTaskCheckedAt(Date.now());
      if (nextTask && nextTask.task_status !== 'failed') { setPrepared(null); setSession(''); }
    }
    const replaced = failures.find(failure => failure instanceof ExchangeApiError && failure.code === 'cdk_replaced');
    const keyReplaced = nextVerification?.code === 'cdk_replaced' || replaced instanceof ExchangeApiError;
    if (keyReplaced) {
      if (replaced instanceof ExchangeApiError) applyVerification({ valid: false, code: 'cdk_replaced', error: replaced.message });
      setTask(null);
      setPrepared(null);
      setSession('');
      exchangeApi.confirmState(cardKey);
      setUncertain(false);
    }
    // Both reads are required before unlocking a retry after an uncertain write.
    const reusable = nextVerification?.valid && nextTask !== undefined && (!nextTask || nextTask.task_status === 'failed');
    const activeTask = nextVerification?.pending === true && !nextVerification.valid && nextTask && !isExchangeTerminal(nextTask.task_status);
    const completedTask = nextVerification && !nextVerification.valid && !nextVerification.pending && nextVerification.code !== 'cdk_replaced' && nextTask?.task_status === 'completed';
    const knownVerification = nextVerification ?? (!verify ? verificationRef.current : null);
    const closedWithTask = knownVerification?.code === 'recharge_closed' && nextTask && nextTask.task_status !== 'failed';
    if (!keyReplaced && (reusable || activeTask || completedTask || closedWithTask)) {
      exchangeApi.confirmState(cardKey);
      setUncertain(false);
      if (reusable) setCancellationBlocked(false);
    }
    const retryDelay = failures.reduce<number>((delay, failure) => failure instanceof ExchangeApiError && failure.retryAfter ? Math.max(delay, failure.retryAfter * 1000) : delay, 0);
    if (failures.length) rememberError(failures[0]);
    else if (!quiet) setError('');
    retryAfter.current = retryDelay;
    if (retryDelay > 0) { setRetryUntil(previous => Math.max(previous, Date.now() + retryDelay)); setNow(Date.now()); }
    if (!quiet) setRefreshing(false);
    setRestoring(false);
    return { verification: nextVerification, task: nextTask };
  }, [applyVerification, cardKey, rememberError]);

  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    if (initialCard.code === 'recharge_closed' && !initialCard.task) setRestoring(false);
    else void refreshState({ signal: controller.signal, quiet: true });
    return () => { mounted.current = false; controller.abort(); readVersion.current += 1; };
  }, [initialCard.code, initialCard.task, refreshState]);

  useEffect(() => {
    if (!active) { setSession(''); setPrepared(null); setCancelConfirm(false); }
  }, [active]);

  const shouldPoll = verification.code !== 'cdk_replaced' && (uncertain || verification.pending === true || Boolean(task && !isExchangeTerminal(task.task_status)));
  useEffect(() => {
    if (!active || !shouldPoll || operation || refreshing) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      await refreshState({ signal: controller.signal, quiet: true });
      if (!controller.signal.aborted) timer = setTimeout(poll, Math.max(document.visibilityState === 'hidden' ? 10_000 : 3_000, retryAfter.current));
    };
    timer = setTimeout(poll, Math.max(3_000, retryAfter.current));
    return () => { controller.abort(); clearTimeout(timer); };
  }, [active, operation, refreshing, refreshState, shouldPoll]);

  useEffect(() => {
    if ((!verification.cancellable && !(verification.code === 'recharge_closed' && task?.task_status === 'pending') && !retryUntil) || !active) return;
    const timer = setInterval(() => {
      const current = Date.now(); setNow(current);
      if (retryUntil && current >= retryUntil) setRetryUntil(0);
    }, 1000);
    return () => clearInterval(timer);
  }, [active, retryUntil, task?.task_status, verification.cancellable, verification.code]);

  const plan = describeExchangePlan(verification.plan_type || task?.plan_type || '');
  const closedWithoutDetails = verification.code === 'recharge_closed' && !verification.plan_type && !task?.plan_type;
  const busy = Boolean(operation);
  const rateLimited = retryUntil > now;
  const ready = verification.valid && !uncertain && !restoring && (!task || task.task_status === 'failed') && !busy;
  const cancellable = !cancellationBlocked && !uncertain && verification.pending === true && verification.cancellable === true && now - verifiedAt < 12_000 && (!task || !isExchangeTerminal(task.task_status));
  const closedCancellation = !cancellationBlocked && !uncertain && verification.code === 'recharge_closed' && task?.task_status === 'pending';
  const cancellationConfirmed = cancellable || (closedCancellation && now - taskCheckedAt < 12_000);
  const completed = task?.task_status === 'completed';
  const failed = task?.task_status === 'failed';

  function prepare(event: FormEvent) {
    event.preventDefault();
    if (!ready || rateLimited || operationRef.current) return;
    setError(''); setNotice('');
    try { setPrepared(parseExchangeSession(session)); }
    catch (failure) { setError(errorMessage(failure)); }
  }

  async function submit() {
    if (!prepared || !ready || rateLimited || operationRef.current) return;
    operationRef.current = true;
    mutationVersion.current += 1;
    const input = prepared;
    setOperation('submit'); setError(''); setNotice(''); setPrepared(null); setSession(''); setCancelConfirm(false); setCancellationBlocked(false);
    try {
      const result = await exchangeApi.createTask(cardKey, input.session);
      if (!mounted.current) return;
      setTask({ task_id: result.task_id, cdk_code: cardKey, task_status: result.status, plan_type: verification.plan_type || '', account_email: input.email, created_at: '', updated_at: '' });
      applyVerification({ ...verification, valid: false, pending: true, cancellable: false });
      setNotice('Заявка принята. Во время оплаты может потребоваться проверка в браузере — оставьте страницу открытой.');
      await refreshState({ quiet: true });
    } catch (failure) {
      if (!mounted.current) return;
      rememberError(failure);
      if (failure instanceof ExchangeApiError && failure.code === 'recharge_closed') {
        applyVerification({ ...verification, valid: false, code: 'recharge_closed', error: failure.message });
      } else if (failure instanceof ExchangeApiError && failure.code === 'cdk_replaced') {
        applyVerification({ valid: false, code: 'cdk_replaced', error: failure.message });
      } else if (failure instanceof ExchangeApiError && failure.status === 409) {
        setUncertain(true);
        if (failure.task_id) setTask({ task_id: failure.task_id, cdk_code: cardKey, task_status: failure.task_status || 'submitted', plan_type: verification.plan_type || '', account_email: '', created_at: '', updated_at: '' });
        setNotice('Для ключа уже существует заявка. Восстанавливаем её состояние.');
        await refreshState({ quiet: true });
      } else if (!(failure instanceof ExchangeApiError) || failure.uncertain) {
        setUncertain(true);
        applyVerification({ ...verification, valid: false, cancellable: false });
        await refreshState({ quiet: true });
      }
    } finally {
      operationRef.current = false;
      if (mounted.current) setOperation(null);
    }
  }

  async function prepareCancellation() {
    if (busy || restoring || refreshing || rateLimited || uncertain || cancellationBlocked || operationRef.current || cancellationRead.current) return;
    cancellationRead.current = true;
    const version = ++readVersion.current;
    const mutation = mutationVersion.current;
    setCancelConfirm(false); setError('');
    setRefreshing(true);
    try {
      if (verificationRef.current.code === 'recharge_closed') {
        // The closed verification response omits key flags; lookup and the cancellation endpoint remain available.
        const currentTask = await exchangeApi.lookupTask(cardKey);
        if (!mounted.current || version !== readVersion.current || mutation !== mutationVersion.current) return;
        setTask(currentTask); setTaskCheckedAt(Date.now()); setNow(Date.now());
        if (currentTask.task_status === 'pending') setCancelConfirm(true);
        else setNotice('Заявка уже не находится в очереди. Дождитесь результата обработки.');
        return;
      }
      const current = await exchangeApi.verify(cardKey);
      if (!mounted.current || version !== readVersion.current || mutation !== mutationVersion.current) return;
      applyVerification(current);
      if (current.pending && current.cancellable) setCancelConfirm(true);
      else { setNotice('Заявку сейчас нельзя отменить. Обновляем результат.'); await refreshState(); }
    } catch (failure) { if (mounted.current && version === readVersion.current && mutation === mutationVersion.current) rememberError(failure); }
    finally { cancellationRead.current = false; if (mounted.current && version === readVersion.current) setRefreshing(false); }
  }

  async function cancel() {
    if (!cancelConfirm || !cancellationConfirmed || restoring || refreshing || cancellationRead.current || rateLimited || operationRef.current) return;
    operationRef.current = true;
    mutationVersion.current += 1;
    setOperation('cancel'); setError(''); setNotice(''); setCancelConfirm(false); setPrepared(null); setSession('');
    try {
      await exchangeApi.cancelTask(cardKey);
      if (!mounted.current) return;
      setTask(null);
      setCancellationBlocked(false);
      applyVerification({ ...verification, valid: false, pending: false, cancellable: false });
      setNotice('Заявка отменена. Проверяем, что ключ снова доступен.');
      // A cancelled record is deleted upstream. Stop its polling and verify availability afresh.
      await refreshState({ quiet: true, manual: true });
    } catch (failure) {
      if (!mounted.current) return;
      rememberError(failure);
      if (failure instanceof ExchangeApiError && failure.code === 'already_running') {
        // A claimed task cannot become cancellable again, even if a stale verification response says otherwise.
        setCancellationBlocked(true);
        applyVerification({ ...verification, valid: false, pending: verification.code === 'recharge_closed' ? false : true, cancellable: false });
        setNotice('Обработка уже началась. Дождитесь результата заявки.');
      } else if (!(failure instanceof ExchangeApiError) || failure.uncertain) {
        setUncertain(true);
        applyVerification({ ...verification, cancellable: false });
      }
      if (!(failure instanceof ExchangeApiError) || failure.status !== 429) await refreshState({ quiet: true });
    } finally { operationRef.current = false; if (mounted.current) setOperation(null); }
  }

  return <div className="exchange-workspace">
    <section className="card-panel exchange-workspace__card" aria-busy={busy || restoring || undefined}>
      <div className="section-title exchange-workspace__header">
        <div><p className="exchange-workspace__eyebrow">Активация ChatGPT · Exchange Station</p><h2>{completed ? 'Всё готово' : prepared ? 'Проверьте аккаунт' : task && !failed ? 'Ваша заявка' : 'Ваш аккаунт ChatGPT'}</h2></div>
        <button type="button" className="text-button" onClick={onReset} disabled={busy}><Icon name="back" size={14} /> Другой ключ</button>
      </div>
      <p className="muted">{completed ? plan.kind === 'credits' ? 'Пополнение API-кредитов завершено. Проверьте баланс в аккаунте.' : plan.kind === 'renewal' ? 'Настройка автопродления завершена. Проверьте подписку в аккаунте.' : 'Подписка активирована. Войдите в аккаунт и проверьте тариф.' : prepared ? 'Зачисление будет выполнено на указанный ниже аккаунт.' : verification.code === 'recharge_closed' ? task ? 'Приём новых заявок приостановлен. Существующая заявка продолжает обрабатываться.' : 'Приём новых заявок приостановлен. Повторите проверку после возобновления сервиса.' : 'Тариф определён по вашему ключу.'}</p>
      <ol className="exchange-workspace__steps" aria-label="Этапы активации"><li className={closedWithoutDetails ? '' : 'is-done'}><span><Icon name={closedWithoutDetails ? 'clock' : 'check'} size={12} /></span>{closedWithoutDetails ? 'Проверка приостановлена' : 'Ключ проверен'}</li><li className={!task || failed ? verification.code === 'recharge_closed' ? '' : 'is-current' : 'is-done'}><span>2</span> Аккаунт</li><li className={task && !failed ? 'is-current' : ''}><span>3</span> Результат</li></ol>
      <div className="exchange-workspace__product">
        <div className="exchange-workspace__product-icon"><Icon name={plan.kind === 'credits' ? 'key' : plan.kind === 'renewal' ? 'refresh' : 'check'} size={25} /></div>
        <div><span className="exchange-workspace__caption">Ваш продукт</span><strong>{plan.name}</strong><span className="exchange-workspace__kind">{plan.kind === 'credits' ? 'Разовое пополнение API-кредитов' : plan.kind === 'renewal' ? 'Восстановление автоматического продления' : plan.kind === 'unknown' ? 'Продукт по ключу' : 'Подписка ChatGPT'}</span></div>
        <span className="exchange-workspace__plan-badge">{verification.plan_type || task?.plan_type || 'Тариф по ключу'}</span>
      </div>
      <ChatgptBrowserNotice />
      {plan.kind === 'credits' ? <Alert>Ключ пополняет API-кредиты. Подписка ChatGPT не меняется.</Alert> : plan.kind === 'renewal' ? <Alert>Ключ привязывает новый способ оплаты к существующей подписке и восстанавливает автопродление. При выполнении этой заявки списания нет.</Alert> : null}
      {verification.code === 'recharge_closed' ? <Alert tone="warning">{verification.error || 'Приём новых заявок временно закрыт.'}</Alert> : verification.code === 'cdk_replaced' ? <Alert tone="error">Ключ был заменён. Используйте новый ключ, полученный у продавца.{verification.error ? <p className="exchange-workspace__detail">{verification.error}</p> : null}</Alert> : !verification.valid && !verification.pending && !task && !uncertain ? <Alert tone="warning">{verification.error || 'Этот ключ сейчас недоступен для отправки.'}</Alert> : null}
      {notice ? <Alert tone="success">{notice}</Alert> : null}
      {error ? <Alert tone="error">{error}</Alert> : null}
      {rateLimited ? <p className="field-hint exchange-workspace__retry" role="status">Повторный запрос будет доступен через {Math.ceil((retryUntil - now) / 1000)} сек.</p> : null}
      {uncertain ? <Alert tone="warning">Ответ на отправку не подтверждён. Заявка могла быть принята. Сначала проверяем ключ и существующую заявку, затем будет доступна новая попытка.</Alert> : null}
      {restoring ? <p className="exchange-workspace__loading" role="status"><span className="spinner" /> Восстанавливаем состояние ключа…</p> : null}
      {busy ? <p className="exchange-workspace__loading" role="status"><span className="spinner" />{operation === 'submit' ? 'Отправляем заявку…' : 'Отменяем заявку…'}</p> : null}
      {task ? <div className={`exchange-workspace__task exchange-workspace__task--${completed ? 'completed' : failed ? 'failed' : 'processing'}`}>
        <div className="exchange-workspace__task-heading"><h3>Состояние заявки</h3><span><Icon name={completed ? 'check' : failed ? 'warning' : 'clock'} size={14} />{taskLabel(task.task_status)}</span></div>
        <p>{completed ? 'Операция завершена поставщиком.' : failed ? 'Поставщик не завершил операцию. Причина указана ниже.' : task.task_status === 'manual_review' ? 'Заявка передана оператору. Мы продолжим проверять результат; при необходимости обратитесь к продавцу.' : 'Результат обновляется автоматически. Во время оплаты может потребоваться проверка в вашем браузере.'}</p>
        {task.failure_reason ? <Alert tone="error">{task.failure_reason}</Alert> : null}
        <dl className="summary-list exchange-workspace__task-details"><div><dt>Номер заявки</dt><dd className="code">{task.task_id}</dd></div>{task.account_email ? <div><dt>Аккаунт</dt><dd>{task.account_email}</dd></div> : null}{task.updated_at ? <div><dt>Обновлено</dt><dd>{displayDate(task.updated_at)}</dd></div> : null}{task.completed_at ? <div><dt>Завершено</dt><dd>{displayDate(task.completed_at)}</dd></div> : null}</dl>
        {task.challenge && !isExchangeTerminal(task.task_status) ? <ExchangeChallenge challenge={task.challenge} cdkCode={cardKey} taskId={task.task_id} onResolved={() => void refreshState({ manual: true })} /> : null}
      </div> : verification.pending ? <Alert>У ключа уже есть активная заявка. Проверяем её состояние по ключу.</Alert> : null}
      {ready ? prepared ? <div className="exchange-workspace__confirmation">
        <h3>Подтверждение активации</h3>
        <dl className="summary-list"><div><dt>Аккаунт</dt><dd><strong>{prepared.email}</strong></dd></div><div><dt>Продукт</dt><dd>{plan.name}</dd></div><div><dt>Ключ</dt><dd className="code">{cardKey}</dd></div></dl>
        <p className="field-hint">Проверьте адрес аккаунта и продукт. После начала обработки изменить аккаунт или отменить зачисление не получится.</p>
        <div className="form-actions"><Button onClick={() => void submit()} loading={operation === 'submit'} disabled={rateLimited}><Icon name="arrow" /> Подтвердить активацию</Button><Button variant="secondary" onClick={() => setPrepared(null)}>Изменить данные</Button></div>
      </div> : <form className="exchange-workspace__session" onSubmit={prepare} noValidate>
        {failed ? <p className="field-hint exchange-workspace__retry">Ключ снова доступен. Для новой попытки получите свежий Session JSON и проверьте причину отказа.</p> : null}
        <label className="field" htmlFor={`${id}-session`}><span>Код сессии Chat Gpt</span><textarea id={`${id}-session`} className="textarea" value={session} onChange={event => setSession(event.target.value)} rows={5} placeholder="Вставьте сюда весь полученный JSON" autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false} maxLength={500_000} /></label>
        <details className="exchange-workspace__help">
          <summary><Icon name="help" size={15} /><span>Как получить Код Сессии и активировать подписку?</span></summary>
          <div>
            <p>Можете войти в свой аккаунт в чат гпт в таком браузере как google, fire fox, safari, chrome.</p>
            <p>После входа в ваш личный аккаунт в браузере, откройте страницу <a href="https://chatgpt.com/api/auth/session" target="_blank" rel="noopener noreferrer">chatgpt.com/api/auth/session <Icon name="external" size={12} /></a>, скопируйте весь полученный JSON и вставьте его в поле выше.</p>
            <p><strong>ОБЯЗАТЕЛЬНО! СКОПИРУЙТЕ КОД ОТ НАЧАЛА ДО КОНЦА!</strong></p>
          </div>
        </details>
        <Button type="submit" disabled={!session.trim() || refreshing || rateLimited}><Icon name="arrow" /> Продолжить</Button>
      </form> : null}
      <div className="form-actions exchange-workspace__status-actions"><Button variant="secondary" onClick={() => void refreshState({ manual: true })} loading={refreshing} disabled={busy || rateLimited}><Icon name="refresh" /> Проверить состояние</Button>{cancellable || closedCancellation ? <Button variant="ghost" onClick={() => void prepareCancellation()} disabled={busy || restoring || refreshing || rateLimited}><Icon name="close" />{closedCancellation ? 'Попробовать отменить заявку в очереди' : 'Отменить заявку в очереди'}</Button> : null}{completed ? <a className="button button--primary" href={plan.kind === 'credits' ? 'https://platform.openai.com/settings/organization/billing/overview' : 'https://chatgpt.com'} target="_blank" rel="noopener noreferrer">{plan.kind === 'credits' ? 'Проверить баланс' : 'Открыть ChatGPT'}<Icon name="external" /></a> : null}</div>
      {cancelConfirm && cancellationConfirmed ? <div className="exchange-workspace__cancel" role="region" aria-label="Подтверждение отмены"><h3>Отменить заявку?</h3><p>{closedCancellation ? 'Приём новых заявок закрыт, но отмена очереди доступна. Состояние заявки проверено. Поставщик решит, можно ли её отменить: если обработка уже началась, отмена будет отклонена.' : 'Если обработка ещё не началась, заявка будет удалена, а ключ станет доступен для новой активации.'}</p><div className="form-actions"><Button variant="danger" onClick={() => void cancel()} loading={operation === 'cancel'} disabled={busy || restoring || refreshing || rateLimited}>Подтвердить отмену</Button><Button variant="secondary" onClick={() => setCancelConfirm(false)} disabled={busy}>Оставить в очереди</Button></div></div> : null}
    </section>
    <ExchangeSubscriptionPanel active={active} />
  </div>;
}

function ExchangeSubscriptionPanel({ active }: { active: boolean }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [token, setToken] = useState('');
  const [summary, setSummary] = useState<ExchangeSubscriptionSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [retryAt, setRetryAt] = useState(0);
  const [now, setNow] = useState(Date.now());
  const lock = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { if (!active) setToken(''); }, [active]);
  useEffect(() => {
    if (!retryAt || !active) return;
    const timer = setInterval(() => {
      const current = Date.now(); setNow(current);
      if (current >= retryAt) setRetryAt(0);
    }, 1000);
    return () => clearInterval(timer);
  }, [active, retryAt]);
  async function check(event: FormEvent) {
    event.preventDefault();
    if (!token.trim() || lock.current || Date.now() < retryAt) return;
    const input = token.trim();
    lock.current = true; setLoading(true); setError(''); setSummary(null); setToken('');
    try {
      const result = await exchangeApi.checkSubscription(input);
      if (!mounted.current) return;
      if (!result.ok) setError(result.error || 'Поставщик не смог проверить подписку. Получите свежий Session или повторите позже.');
      else if (result.summary) setSummary(result.summary);
      else setError('В ответе поставщика отсутствуют данные подписки.');
    } catch (failure) {
      if (!mounted.current) return;
      setError(errorMessage(failure));
      if (failure instanceof ExchangeApiError && failure.retryAfter) { setRetryAt(Date.now() + failure.retryAfter * 1000); setNow(Date.now()); }
    }
    finally { lock.current = false; if (mounted.current) setLoading(false); }
  }
  return <section className="card-panel exchange-workspace__subscription"><button type="button" className="disclosure-button" onClick={() => { setOpen(previous => !previous); setToken(''); }} aria-expanded={open} aria-controls={`${id}-content`}><span><Icon name="search" /> Проверить подписку аккаунта</span><Icon name="chevron" /></button>
    <div id={`${id}-content`} hidden={!open}><p className="muted">Узнайте текущий тариф и регион оплаты до или после активации. Проверка не использует ключ и не изменяет подписку.</p>
      <form onSubmit={check}><label className="field" htmlFor={`${id}-token`}><span>Session JSON или accessToken</span><textarea id={`${id}-token`} className="textarea" rows={3} value={token} onChange={event => setToken(event.target.value)} placeholder="Вставьте сеанс или токен нужного аккаунта" autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false} maxLength={500_000} disabled={loading} /></label><p className="field-hint">Для этой проверки sessionToken не требуется. После отправки поле очищается.</p><Button type="submit" variant="secondary" loading={loading} disabled={!token.trim() || retryAt > now}>Проверить подписку</Button></form>
      {retryAt > now ? <p className="field-hint exchange-workspace__retry" role="status">Повторная проверка через {Math.ceil((retryAt - now) / 1000)} сек.</p> : null}
      {error ? <Alert tone="error">{error}</Alert> : null}
      {summary ? <><Alert tone={summary.has_active_subscription ? 'success' : 'info'}>{summary.has_active_subscription ? 'На аккаунте есть активная подписка.' : 'Активная подписка не обнаружена.'}</Alert><dl className="summary-list exchange-workspace__subscription-details">
        <div><dt>Аккаунт</dt><dd>{summary.account_email || 'Не указан'}</dd></div><div><dt>Текущий тариф аккаунта</dt><dd>{summary.plan_type || 'Не указан'}</dd></div>{summary.subscription_plan ? <div><dt>План подписки</dt><dd>{summary.subscription_plan}</dd></div> : null}<div><dt>Валюта оплаты</dt><dd>{summary.billing_currency?.toUpperCase() || 'Не указана'}</dd></div>{summary.billing_period ? <div><dt>Период оплаты</dt><dd>{lookupMessage({ monthly: 'Ежемесячно', yearly: 'Ежегодно', annual: 'Ежегодно' }, summary.billing_period) || summary.billing_period}</dd></div> : null}{summary.purchase_origin_platform ? <div><dt>Где оформлена подписка</dt><dd>{summary.purchase_origin_platform}</dd></div> : null}<div><dt>Действует до</dt><dd>{displayDate(summary.expires_at)}</dd></div><div><dt>Следующее продление</dt><dd>{displayDate(summary.renews_at)}</dd></div>{summary.cancels_at ? <div><dt>Отмена с</dt><dd>{displayDate(summary.cancels_at)}</dd></div> : null}<div><dt>Автоматическое продление</dt><dd>{summary.will_renew === true ? 'Включено' : summary.will_renew === false ? 'Выключено' : 'Не указано'}</dd></div>{summary.subscription_cancelled_detected !== undefined ? <div><dt>Отмена подписки обнаружена</dt><dd>{summary.subscription_cancelled_detected ? 'Да' : 'Нет'}</dd></div> : null}</dl><p className="field-hint">Это текущий тариф аккаунта. Он может отличаться от продукта, указанного на ключе.</p></> : null}
    </div>
  </section>;
}
