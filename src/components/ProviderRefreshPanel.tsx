import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { redeemApi, providerMessage, RedeemApiError } from '../lib/providerApi';
import type { RedeemCard, RedeemEnvelope, RedeemRefreshResult, RedeemSubscriptionResult } from '../lib/providerTypes';
import { Alert, Button, Icon } from './ui';
import './ProviderRefreshPanel.css';

interface Props {
  card: RedeemCard;
  cardKey: string;
  presentation?: 'claude' | 'provider';
}

type RefreshResponse = RedeemEnvelope<RedeemRefreshResult> | RedeemEnvelope<RedeemSubscriptionResult>;
interface PendingRefresh {
  cardKey: string;
  session: string;
  retryAt: number;
  uncertainRetries: number;
}

// Keep the reservation when a panel unmounts while the server request is still running.
// The registry contains only CDKEY identities, never SessionKeys.
const inflightClaudeRequests = new Set<string>();

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function stringField(data: Record<string, unknown> | null, field: string): string {
  return typeof data?.[field] === 'string' ? data[field] : '';
}

function formatDate(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) return 'Недоступна';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return 'Недоступна';
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return `${date.toLocaleString('ru-RU')} (${timezone})`;
}

function ResultDetails({ result, gpt }: { result: RefreshResponse; gpt: boolean }) {
  const data = record(result.data);
  if (!data) return null;
  const accountInfo = record(data.account_info);
  const verification = Array.isArray(data.verify_result) ? data.verify_result : null;
  const subscription = verification?.[0] === true && Array.isArray(verification[1]) ? verification[1] : null;
  const plan = typeof subscription?.[0] === 'string' ? subscription[0] : '';
  const accountId = stringField(data, 'user_id') || (typeof subscription?.[2] === 'string' ? subscription[2] : '');
  const submittedUid = stringField(data, 'submitted_uid');
  const redeemedUid = stringField(data, 'redeemed_uid');
  const checkedUid = stringField(accountInfo, 'uid');
  const replayedAt = typeof data.replayed_at === 'number' ? new Date(data.replayed_at * 1000) : null;

  return <div className="provider-refresh__details" aria-live="polite">
    {gpt && subscription ? <>
      <Alert tone={plan === 'free' ? 'warning' : 'success'}>{plan === 'free' ? 'У аккаунта пока нет платной подписки. Повторите проверку позже или обратитесь в поддержку.' : `Сейчас у аккаунта активен тариф ${plan}. Сверьте его с тарифом вашего ключа.`}</Alert>
      <dl className="summary-list">
        <div><dt>Текущий тариф</dt><dd>{plan || 'Недоступен'}</dd></div>
        {accountId ? <div><dt>UUID аккаунта</dt><dd className="code">{accountId}</dd></div> : null}
        {subscription[1] ? <div><dt>Срок подписки</dt><dd>{formatDate(subscription[1])}</dd></div> : null}
      </dl>
    </> : null}
    {data.uid_mismatch === true || submittedUid || redeemedUid ? <>
      <Alert tone="warning">SessionKey принадлежит другому аккаунту. Используйте SessionKey аккаунта, на котором был активирован ключ.</Alert>
      <dl className="summary-list">
        {redeemedUid ? <div><dt>Аккаунт исходной активации</dt><dd className="code">{redeemedUid}</dd></div> : null}
        {submittedUid ? <div><dt>Аккаунт SessionKey</dt><dd className="code">{submittedUid}</dd></div> : null}
      </dl>
    </> : null}
    {accountInfo ? <>
      <p className="field-hint">Данные последней проверки аккаунта. Их наличие само по себе не подтверждает зачисление подписки.</p>
      <dl className="summary-list">
        {checkedUid ? <div><dt>UUID проверенного аккаунта</dt><dd className="code">{checkedUid}</dd></div> : null}
        <div><dt>Дата регистрации</dt><dd>{formatDate(accountInfo.created_at)}</dd></div>
      </dl>
    </> : null}
    {!gpt && stringField(data, 'uid') && !accountInfo && !redeemedUid ? <dl className="summary-list"><div><dt>UUID аккаунта</dt><dd className="code">{stringField(data, 'uid')}</dd></div></dl> : null}
    {data.replayed === true ? <p className="field-hint">Показан сохранённый результат предыдущего запроса. Новое зачисление не выполнялось.{replayedAt && Number.isFinite(replayedAt.getTime()) ? ` Время результата: ${formatDate(replayedAt.toISOString())}.` : ''}</p> : null}
    {stringField(data, 'note') ? <p className="field-hint">{stringField(data, 'note')}</p> : null}
  </div>;
}

export default function ProviderRefreshPanel({ card, cardKey, presentation = 'provider' }: Props) {
  const [open, setOpen] = useState(false);
  const [credential, setCredential] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<RefreshResponse | null>(null);
  const [requestId, setRequestId] = useState('');
  const [retryAt, setRetryAt] = useState<number | null>(null);
  const [remaining, setRemaining] = useState(0);
  const pending = useRef<PendingRefresh | null>(null);
  const busyRef = useRef(false);
  const generation = useRef(0);
  const fieldId = useId();
  const contentId = useId();
  const gpt = card.app === 'gpt';
  const claude = card.app === 'claude' || card.app === 'claude_s';
  const providerPresentation = gpt && presentation === 'provider';

  useEffect(() => {
    generation.current += 1;
    pending.current = null;
    busyRef.current = false;
    setCredential('');
    setConfirmed(false);
    setBusy(false);
    setError('');
    setResult(null);
    setRequestId('');
    setRetryAt(null);
    setRemaining(0);
    return () => { generation.current += 1; pending.current = null; };
  }, [cardKey, card.app]);

  useEffect(() => {
    if (retryAt === null) return;
    const update = () => setRemaining(Math.max(0, Math.ceil((retryAt - Date.now()) / 1000)));
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [retryAt]);

  function clearPending() {
    pending.current = null;
    setRetryAt(null);
    setRemaining(0);
  }

  function pauseSameRequest(operation: PendingRefresh, seconds: number) {
    operation.retryAt = Date.now() + Math.max(0, seconds) * 1000;
    pending.current = operation;
    setRetryAt(operation.retryAt);
    setRemaining(Math.max(0, Math.ceil(seconds)));
  }

  async function execute(operation: PendingRefresh, polling: boolean) {
    if (busyRef.current || (polling && Date.now() < operation.retryAt)) return;
    if (claude && inflightClaudeRequests.has(operation.cardKey)) {
      setError('Предыдущий запрос зачисления для этого ключа ещё выполняется. Дождитесь его результата.');
      return;
    }
    const requestGeneration = generation.current;
    if (claude) inflightClaudeRequests.add(operation.cardKey);
    busyRef.current = true;
    setBusy(true);
    setError('');
    setResult(null);
    setRequestId('');
    // Keep only the exact pending Claude request in memory for result polling.
    setCredential('');
    setConfirmed(false);
    try {
      const response = gpt
        ? await redeemApi.refreshSubscription(operation.session)
        : await redeemApi.refreshClaude(operation.cardKey, operation.session);
      if (requestGeneration !== generation.current) return;
      setResult(response);
      const responseWithId = response as RefreshResponse & { requestId?: string };
      setRequestId(responseWithId.requestId ?? '');
      const data = record(response.data);
      const code = response.code || stringField(data, 'status_code');
      if (claude && (code === 'rebind.processing' || code === 'rebind.cooldown')) {
        operation.uncertainRetries = 0;
        const interval = typeof data?.retry_after === 'number' && Number.isFinite(data.retry_after) && data.retry_after >= 0 ? data.retry_after : 30;
        pauseSameRequest(operation, interval);
      } else {
        clearPending();
      }
    } catch (cause) {
      if (requestGeneration !== generation.current) return;
      if (cause instanceof RedeemApiError) setRequestId(cause.requestId ?? '');
      if (claude && cause instanceof RedeemApiError && cause.uncertain && operation.uncertainRetries < 1) {
        operation.uncertainRetries += 1;
        pauseSameRequest(operation, 5);
        setError(`${cause.message} Запрос мог быть принят. После короткого ожидания проверьте результат теми же данными.`);
      } else {
        clearPending();
        setError(cause instanceof Error ? cause.message : 'Не удалось проверить подписку. Попробуйте позже.');
      }
    } finally {
      if (claude) inflightClaudeRequests.delete(operation.cardKey);
      if (requestGeneration === generation.current) { busyRef.current = false; setBusy(false); }
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (busyRef.current || pending.current || (claude && !confirmed)) return;
    setError('');
    const session = credential.trim();
    if (!session) { setError(gpt ? 'Вставьте полный сеанс ChatGPT или токен доступа.' : 'Вставьте SessionKey аккаунта Claude.'); return; }
    if (claude && (!/^(?:sessionKey=)?sk-ant-sid/.test(session) || session.length > 2000)) {
      setError('SessionKey должен начинаться с sk-ant-sid и содержать не более 2000 символов.');
      return;
    }
    void execute({ cardKey, session, retryAt: 0, uncertainRetries: 0 }, false);
  }

  if (!gpt && !claude) return null;
  const data = result ? record(result.data) : null;
  const statusCode = result?.code || stringField(data, 'status_code');
  const waiting = retryAt !== null;
  const processing = statusCode === 'rebind.processing';
  const verification = Array.isArray(data?.verify_result) ? data.verify_result : null;
  const verificationFailed = gpt && verification?.[0] === false;
  const resultMessage = result ? providerMessage(statusCode || undefined,
    verificationFailed && typeof verification?.[1] === 'string' ? verification[1] : result.msg) : '';
  const mismatchDetails = data?.uid_mismatch === true || stringField(data, 'submitted_uid') || stringField(data, 'redeemed_uid');
  const showResultMessage = result !== null && !mismatchDetails && (!gpt || verification?.[0] !== true);

  return <section className={`${providerPresentation ? '' : 'repair-section '}provider-refresh provider-refresh--${presentation}`}>
    {providerPresentation ? <header className="provider-refresh__header">
      <h3>Проверка подписки ChatGPT</h3>
      <p>Если после активации подписка не появилась, получите Session по инструкции выше и вставьте её или токен доступа ниже.</p>
    </header> : <button type="button" className="disclosure-button" onClick={() => setOpen(previous => !previous)} aria-expanded={open} aria-controls={contentId}>
      Подписка не появилась? <span>{gpt ? 'Проверить подписку' : 'Ручное зачисление'} <Icon name="chevron" size={14} /></span>
    </button>}
    <div id={contentId} className={providerPresentation ? 'provider-refresh__card' : 'repair-content'} hidden={!providerPresentation && !open}>
      {!providerPresentation ? <><h3>{gpt ? 'Проверка подписки ChatGPT' : 'Ручное зачисление Claude'}</h3>
      <p className="muted">{gpt ? 'Проверьте текущий тариф аккаунта с помощью сеанса ChatGPT. Проверка не расходует ключ активации.' : 'Если подписка не появилась после активации, используйте SessionKey того же аккаунта Claude.'}</p></> : null}
      <form onSubmit={submit} noValidate>
        <label className="field" htmlFor={fieldId}>
          <span>{providerPresentation ? <span className="required" aria-hidden="true">* </span> : null}{gpt ? 'Сеанс ChatGPT или токен доступа' : 'Claude SessionKey'}</span>
          {gpt ? <span className="provider-refresh__textarea-wrap"><textarea id={fieldId} className={providerPresentation ? 'textarea' : 'textarea code'} rows={5} value={credential} onChange={event => setCredential(event.target.value)} maxLength={providerPresentation ? 10_000 : undefined} placeholder="Вставьте весь JSON сеанса или accessToken" autoComplete="off" spellCheck={false} disabled={busy || waiting} />{providerPresentation ? <span className="provider-refresh__character-count" aria-hidden="true">{credential.length} / 10000</span> : null}</span> : <input id={fieldId} className="input" type="password" value={credential} onChange={event => setCredential(event.target.value)} maxLength={2000} autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder="sk-ant-sid…" disabled={busy || waiting} />}
        </label>
        {!providerPresentation ? <p className="field-hint">{gpt ? <><a href="https://chatgpt.com/api/auth/session" target="_blank" rel="noopener noreferrer">Откройте сеанс ChatGPT</a> после входа и скопируйте его целиком.</> : 'F12 → Application → Cookies → https://claude.ai → sessionKey. Не передавайте SessionKey посторонним.'} После отправки поле очищается.</p> : null}
        {claude ? <label className="checkbox-field"><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} disabled={busy || waiting} /><span>Я проверил аккаунт Claude: подписка ещё не зачислена. SessionKey принадлежит аккаунту исходной активации.</span></label> : null}
        <Button type="submit" loading={busy} disabled={waiting || (claude && (!credential.trim() || !confirmed))}><Icon name="refresh" />{gpt ? 'Проверить подписку' : 'Выполнить зачисление'}</Button>
      </form>
      {error ? <Alert tone="error">{error}</Alert> : null}
      {showResultMessage && resultMessage ? <Alert tone={verificationFailed ? 'error' : waiting ? 'info' : result.success ? 'success' : 'error'}>{resultMessage}</Alert> : null}
      {result ? <ResultDetails result={result} gpt={gpt} /> : null}
      {waiting ? <div className="stack provider-refresh__retry">
        <p className="field-hint" role="status">{remaining > 0 ? `Следующая проверка доступна через ${remaining} сек.` : processing ? 'Можно проверить результат выполняющегося зачисления.' : 'Можно повторить запрос с прежними данными.'} Для проверки используются данные предыдущего запроса.</p>
        <div className="form-actions">
          <Button type="button" variant="secondary" onClick={() => { if (pending.current) void execute(pending.current, true); }} loading={busy} disabled={remaining > 0}><Icon name="refresh" /> Проверить результат</Button>
          <Button type="button" variant="ghost" onClick={() => { clearPending(); setConfirmed(false); }} disabled={busy}>Завершить проверку</Button>
        </div>
        <p className="field-hint">Завершение проверки удалит SessionKey с этой страницы; уже принятый сервером запрос продолжит выполняться.</p>
      </div> : null}
      {requestId ? <p className="field-hint provider-refresh__request-id">Для поддержки — ID запроса: <code>{requestId}</code></p> : null}
    </div>
  </section>;
}
