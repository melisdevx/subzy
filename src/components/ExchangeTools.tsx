import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { exchangeApi, ExchangeApiError } from '../lib/exchangeApi';
import { lookupMessage } from '../lib/messages';
import { describeExchangePlan, isExchangeTerminal, parseExchangeCodes, parseExchangeSession, type ExchangeBatchItem, type ExchangeBatchResult, type ExchangeTask, type ExchangeVerification } from '../lib/exchangeTypes';
import { Alert, Button, Icon } from './ui';
import './ExchangeTools.css';

interface Props { configured: boolean; batchConfigured: boolean; }
type Tab = 'lookup' | 'batch';
interface CheckedCode { code: string; verification?: ExchangeVerification; error?: string; }
interface PreparedBatch { items: ExchangeBatchItem[]; emails: string[]; checks: ExchangeVerification[]; fingerprint: string; idempotencyKey: string; }
interface Attempt { codes: string[]; fingerprint: string; idempotencyKey: string; }

const statusLabels: Record<string, string> = { pending: 'В очереди', submitted: 'Выполняется', manual_review: 'На ручной проверке', completed: 'Завершена', failed: 'Не выполнена' };
function message(error: unknown) { return error instanceof Error ? error.message : 'Не удалось выполнить запрос. Попробуйте позже.'; }
function waitingSeconds(error: unknown, fallback = 6) { return error instanceof ExchangeApiError && typeof error.retryAfter === 'number' ? Math.max(0, error.retryAfter) : fallback; }
function normalizeCodes(value: string) { return [...new Set(parseExchangeCodes(value).map(code => code.toUpperCase()))]; }
function countryName(country?: string) {
  if (!country) return 'Без ограничения региона';
  try { return new Intl.DisplayNames(['ru'], { type: 'region' }).of(country.toUpperCase()) || country; }
  catch { return country; }
}

function TaskResults({ tasks, caption }: { tasks: ExchangeTask[]; caption: string }) {
  if (!tasks.length) return <p className="empty-state" role="status">Задачи не найдены.</p>;
  return <div className="table-wrap exchange-tools__results" tabIndex={0} aria-label={caption}>
    <table className="results-table"><caption>{caption}</caption>
      <thead><tr><th scope="col">Ключ</th><th scope="col">Задача</th><th scope="col">Тариф</th><th scope="col">Аккаунт</th><th scope="col">Статус</th><th scope="col">Даты поставщика</th><th scope="col">Подробности</th></tr></thead>
      <tbody>{tasks.map(task => <tr key={`${task.cdk_code}:${task.task_id}`}>
        <td className="code">{task.cdk_code}<a className="exchange-tools__opening" href={`?cdkey=${encodeURIComponent(task.cdk_code)}#activation`}>Открыть активацию ключа</a></td>
        <td className="code">{task.task_id}</td><td>{describeExchangePlan(task.plan_type).name}</td><td>{task.account_email || '—'}</td>
        <td><span className={`exchange-tools__status exchange-tools__status--${task.task_status === 'completed' || task.task_status === 'failed' ? task.task_status : 'processing'}`}>{lookupMessage(statusLabels, task.task_status) || 'Выполняется'}</span>{!lookupMessage(statusLabels, task.task_status) ? <p className="field-hint">{task.task_status}</p> : null}</td>
        <td>Создана: {task.created_at || '—'}<br />Обновлена: {task.updated_at || '—'}{task.completed_at ? <><br />Завершена: {task.completed_at}</> : null}</td>
        <td className="exchange-tools__detail">{task.failure_reason || '—'}{task.challenge ? <p className="field-hint">Нужна личная проверка пользователя в браузере. Откройте активацию этого ключа.</p> : null}</td>
      </tr>)}</tbody>
    </table>
  </div>;
}

function LookupTools({ configured }: { configured: boolean }) {
  const id = useId();
  const [value, setValue] = useState('');
  const [method, setMethod] = useState<'GET' | 'POST'>('POST');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [tasks, setTasks] = useState<ExchangeTask[] | null>(null);
  const [missing, setMissing] = useState<CheckedCode[]>([]);
  const [retryAt, setRetryAt] = useState(0);
  const [now, setNow] = useState(Date.now());
  const busyRef = useRef(false);

  useEffect(() => { if (!retryAt) return; const timer = window.setInterval(() => setNow(Date.now()), 1000); return () => window.clearInterval(timer); }, [retryAt]);
  const remaining = Math.max(0, Math.ceil((retryAt - now) / 1000));

  async function lookup(event: FormEvent) {
    event.preventDefault();
    if (!configured || busyRef.current || Date.now() < retryAt) return;
    setError('');
    try {
      const codes = normalizeCodes(value);
      busyRef.current = true; setBusy(true);
      const response = await exchangeApi.lookupTasks(codes, method);
      setTasks(response.tasks);
      const found = new Set(response.tasks.map(task => task.cdk_code.toUpperCase()));
      setMissing(codes.filter(code => !found.has(code)).map(code => ({ code })));
      setRetryAt(0);
    } catch (cause) {
      setError(message(cause));
      if (cause instanceof ExchangeApiError && cause.retryAfter !== null) { setRetryAt(Date.now() + cause.retryAfter * 1000); setNow(Date.now()); }
    } finally { busyRef.current = false; setBusy(false); }
  }

  async function checkMissing() {
    if (busyRef.current || Date.now() < retryAt) return;
    busyRef.current = true; setBusy(true); setError('');
    const checked: CheckedCode[] = [];
    try {
      for (const item of missing) {
        try {
          const verification = await exchangeApi.verify(item.code);
          checked.push({ code: item.code, verification });
          if (verification.code === 'recharge_closed') {
            setError(verification.error || 'Поставщик временно приостановил активацию.');
            break;
          }
        } catch (cause) {
          checked.push({ code: item.code, error: message(cause) });
          if (cause instanceof ExchangeApiError && cause.status === 429) {
            setRetryAt(Date.now() + waitingSeconds(cause) * 1000); setNow(Date.now()); break;
          }
        }
      }
      setMissing(previous => previous.map(item => checked.find(result => result.code === item.code) || item));
    } finally { busyRef.current = false; setBusy(false); }
  }

  return <div className="stack">
    <p className="field-hint">Узнайте статус задач по ключам Exchange Station. Один запрос проверяет до 100 уникальных ключей.</p>
    <form className="stack" onSubmit={lookup} noValidate>
      <label className="field" htmlFor={`${id}-codes`}><span>Ключи активации</span><textarea id={`${id}-codes`} className="textarea code" rows={5} value={value} onChange={event => setValue(event.target.value)} placeholder="Каждый ключ с новой строки" autoComplete="off" autoCapitalize="none" spellCheck={false} disabled={busy} /></label>
      <p className="field-hint">Разделители: перенос строки, пробел, запятая или точка с запятой. Повторы удаляются.</p>
      <label className="field exchange-tools__method" htmlFor={`${id}-method`}><span>Способ запроса</span><select id={`${id}-method`} className="input" value={method} onChange={event => setMethod(event.target.value as 'GET' | 'POST')} disabled={busy}><option value="POST">POST — рекомендуемый</option><option value="GET">GET</option></select></label>
      {error ? <Alert tone="error">{error}</Alert> : null}
      {remaining > 0 ? <p className="field-hint" role="status">Повторная проверка через {remaining} сек.</p> : null}
      <Button type="submit" loading={busy} disabled={!configured || remaining > 0 || !value.trim()}><Icon name="search" /> Найти задачи</Button>
    </form>
    {tasks ? <TaskResults tasks={tasks} caption={`Результаты поиска: ${tasks.length}`} /> : null}
    {missing.length ? <div className="exchange-tools__missing">
      <Alert tone="info">Для {missing.length} ключей задач нет в ответе. Ключ может быть ещё не использован или заменён; отсутствие задачи не подтверждает недействительность ключа.</Alert>
      <ul className="exchange-tools__item-list">{missing.map(item => <li key={item.code}><code>{item.code}</code><span>{item.error || (item.verification?.code === 'cdk_replaced' ? 'Ключ заменён. Используйте новый ключ.' : item.verification?.valid ? 'Ключ доступен' : item.verification?.pending ? 'Задача выполняется' : item.verification?.error || 'Нет задачи в ответе')}</span>{item.verification?.valid ? <p className="field-hint">{describeExchangePlan(item.verification.plan_type).name} · {countryName(item.verification.country)}</p> : null}</li>)}</ul>
      <Button type="button" variant="secondary" loading={busy} disabled={remaining > 0 || !configured} onClick={() => void checkMissing()}><Icon name="search" /> Проверить ключи без задачи</Button>
    </div> : null}
  </div>;
}

function parseBatch(value: string): { items: ExchangeBatchItem[]; emails: string[] } {
  let document: unknown;
  try { document = JSON.parse(value); } catch { throw new Error('Вставьте JSON-массив заявок или объект с массивом items.'); }
  const entries = Array.isArray(document) ? document : document && typeof document === 'object' && 'items' in document ? document.items : null;
  if (!Array.isArray(entries) || entries.length < 1 || entries.length > 50) throw new Error('В партии должно быть от 1 до 50 заявок.');
  const emails: string[] = [];
  const items = entries.map((entry: unknown, index): ExchangeBatchItem => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`Заявка ${index + 1}: нужен JSON-объект.`);
    const item = entry as Record<string, unknown>;
    if (typeof item.cdk_code !== 'string' || !item.cdk_code.trim() || item.cdk_code.length > 2048) throw new Error(`Заявка ${index + 1}: укажите полный cdk_code.`);
    if (typeof item.session_json !== 'string') throw new Error(`Заявка ${index + 1}: session_json должен быть строкой полного JSON сеанса.`);
    let session: { session: string; email: string };
    try { session = parseExchangeSession(item.session_json); } catch (cause) { throw new Error(`Заявка ${index + 1}: ${message(cause)}`); }
    if (item.ref !== undefined && typeof item.ref !== 'string') throw new Error(`Заявка ${index + 1}: ref должен быть строкой.`);
    emails.push(session.email);
    return { cdk_code: item.cdk_code.trim(), session_json: session.session, ...(typeof item.ref === 'string' ? { ref: item.ref } : {}) };
  });
  if (new TextEncoder().encode(JSON.stringify({ items })).length > 1_048_576) throw new Error('Партия превышает допустимый размер 1 МБ. Разделите её на несколько запросов.');
  return { items, emails };
}

async function fingerprint(items: ExchangeBatchItem[]) {
  const bytes = new TextEncoder().encode(JSON.stringify({ items }));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

function BatchTools({ configured, batchConfigured }: Props) {
  const id = useId();
  const [value, setValue] = useState('');
  const [prepared, setPrepared] = useState<PreparedBatch | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [uncertain, setUncertain] = useState(false);
  const [attempt, setAttempt] = useState<Attempt | null>(null);
  const [receipt, setReceipt] = useState<ExchangeBatchResult | null>(null);
  const [tasks, setTasks] = useState<ExchangeTask[]>([]);
  const [pollError, setPollError] = useState('');
  const [checking, setChecking] = useState(false);
  const [retryAt, setRetryAt] = useState(0);
  const [now, setNow] = useState(Date.now());
  const busyRef = useRef(false);
  const checkingRef = useRef(false);
  const tasksRef = useRef<ExchangeTask[]>([]);
  const generation = useRef(0);
  const alive = useRef(true);

  useEffect(() => { alive.current = true; return () => { alive.current = false; generation.current += 1; }; }, []);
  useEffect(() => { if (!retryAt) return; const timer = window.setInterval(() => setNow(Date.now()), 1000); return () => window.clearInterval(timer); }, [retryAt]);
  const remaining = Math.max(0, Math.ceil((retryAt - now) / 1000));

  async function prepare(event: FormEvent) {
    event.preventDefault();
    if (!configured || !batchConfigured || busyRef.current || checkingRef.current || Date.now() < retryAt) return;
    busyRef.current = true; setBusy(true); setError(''); setPrepared(null); setConfirmed(false);
    try {
      const parsed = parseBatch(value);
      const hash = await fingerprint(parsed.items);
      if (uncertain && attempt && hash !== attempt.fingerprint) throw new Error('Результат предыдущей партии ещё неизвестен. Сначала проверьте её задачи; для повторного запроса вставьте прежнее содержимое партии.');
      const checks: ExchangeVerification[] = [];
      for (const item of parsed.items) {
        const check = await exchangeApi.verify(item.cdk_code);
        if (check.code === 'recharge_closed') throw new Error(check.error || 'Поставщик временно приостановил активацию.');
        checks.push(check);
      }
      if (!alive.current) return;
      setPrepared({ ...parsed, checks, fingerprint: hash, idempotencyKey: attempt?.fingerprint === hash ? attempt.idempotencyKey : crypto.randomUUID() });
    } catch (cause) {
      if (!alive.current) return;
      setError(message(cause));
      if (cause instanceof ExchangeApiError && cause.retryAfter !== null) { setRetryAt(Date.now() + cause.retryAfter * 1000); setNow(Date.now()); }
    } finally { busyRef.current = false; if (alive.current) setBusy(false); }
  }

  async function send() {
    if (!prepared || !confirmed || busyRef.current || checkingRef.current || Date.now() < retryAt) return;
    const batch = prepared;
    const nextAttempt: Attempt = { codes: batch.items.map(item => item.cdk_code), fingerprint: batch.fingerprint, idempotencyKey: batch.idempotencyKey };
    generation.current += 1;
    busyRef.current = true; setBusy(true); setError(''); setReceipt(null); setTasks([]); tasksRef.current = [];
    setAttempt(nextAttempt); setValue(''); setPrepared(null); setConfirmed(false); setPollError('');
    try {
      const response = await exchangeApi.createBatch(batch.items, batch.idempotencyKey);
      if (!alive.current) return;
      setReceipt(response); setUncertain(false); setRetryAt(0);
    } catch (cause) {
      if (!alive.current) return;
      setError(message(cause)); setUncertain(!(cause instanceof ExchangeApiError) || cause.uncertain);
      if (cause instanceof ExchangeApiError && cause.retryAfter !== null) { setRetryAt(Date.now() + cause.retryAfter * 1000); setNow(Date.now()); }
    } finally { busyRef.current = false; if (alive.current) setBusy(false); }
  }

  async function queryProgress(codes: string[], signal?: AbortSignal) {
    if (checkingRef.current || !codes.length || Date.now() < retryAt) return;
    const requestGeneration = generation.current;
    checkingRef.current = true; setChecking(true);
    try {
      const response = await exchangeApi.lookupTasks([...new Set(codes)], 'POST', signal);
      if (!alive.current || signal?.aborted || requestGeneration !== generation.current) return;
      const updated = new Map(tasksRef.current.map(task => [task.cdk_code.toUpperCase(), task]));
      for (const task of response.tasks) updated.set(task.cdk_code.toUpperCase(), task);
      tasksRef.current = [...updated.values()]; setTasks(tasksRef.current); setPollError('');
      const found = new Set(response.tasks.map(task => task.cdk_code.toUpperCase()));
      const absent = codes.filter(code => !found.has(code.toUpperCase()));
      if (absent.length) setPollError(`Поставщик пока не вернул задачи для ${absent.length} ключей. Это не подтверждает, что заявки не были приняты.`);
      setRetryAt(0);
      // A lookup may return tasks from an earlier attempt. Only an exact idempotent
      // batch receipt can settle an uncertain batch and permit a different payload.
    } catch (cause) {
      if (!alive.current || signal?.aborted || requestGeneration !== generation.current) return;
      setPollError(message(cause));
      if (cause instanceof ExchangeApiError && cause.retryAfter !== null) { setRetryAt(Date.now() + cause.retryAfter * 1000); setNow(Date.now()); }
    } finally { checkingRef.current = false; if (alive.current && requestGeneration === generation.current) setChecking(false); }
  }

  useEffect(() => {
    if (!receipt || !configured) return;
    const controller = new AbortController();
    let timer: number | null = null;
    let stopped = false;
    async function poll() {
      if (stopped || document.hidden) { if (!stopped) timer = window.setTimeout(() => void poll(), 6000); return; }
      const codes = receipt!.results.filter(entry => {
        if (entry.status !== 'accepted' && !(entry.status === 'conflict' && entry.code === 'task_in_progress')) return false;
        const task = tasksRef.current.find(item => item.cdk_code.toUpperCase() === entry.cdk_code.toUpperCase());
        return !isExchangeTerminal(task?.task_status || entry.task_status || 'submitted');
      }).map(entry => entry.cdk_code);
      if (!codes.length) return;
      await queryProgress(codes, controller.signal);
      if (!stopped) timer = window.setTimeout(() => void poll(), Math.max(6000, retryAt - Date.now()));
    }
    timer = window.setTimeout(() => void poll(), Math.max(6000, retryAt - Date.now()));
    return () => { stopped = true; controller.abort(); if (timer !== null) window.clearTimeout(timer); };
  }, [receipt, configured, retryAt]);

  const disabled = !configured || !batchConfigured;
  return <div className="stack">
    <p className="field-hint">Создайте от 1 до 50 заявок. Каждая содержит свой ключ и полный Session JSON аккаунта. Поставщик обрабатывает заявки отдельно; часть партии может быть отклонена.</p>
    {!batchConfigured ? <Alert tone="info">Пакетная активация станет доступна после подключения оператором ключа партнёрского API на сервере.</Alert> : null}
    {uncertain ? <Alert tone="warning">Запрос мог быть принят. Проверьте задачи и вручную вставьте то же содержимое партии для получения результата с прежним ключом запроса. Найденные задачи могут относиться к предыдущей попытке.</Alert> : null}
    {attempt ? <p className="field-hint exchange-tools__idempotency">Ключ повторного запроса: <code>{attempt.idempotencyKey}</code>. Сохраните его вместе с номером партии для поддержки.</p> : null}
    {!prepared ? <form className="stack" onSubmit={prepare} noValidate>
      <label className="field" htmlFor={`${id}-batch`}><span>JSON партии заявок</span><textarea id={`${id}-batch`} className="textarea code" rows={8} value={value} onChange={event => setValue(event.target.value)} placeholder={'[{"cdk_code":"ВАШ-КЛЮЧ","session_json":"полный JSON сеанса строкой","ref":"номер заказа"}]'} autoComplete="off" autoCapitalize="none" spellCheck={false} disabled={busy || disabled} /></label>
      <p className="field-hint">Session должен содержать accessToken, sessionToken и email. После отправки все сеансы удаляются с этой страницы. API-ключ поставщика в браузер не передаётся.</p>
      <Button type="submit" loading={busy} disabled={disabled || checking || remaining > 0 || !value.trim()}><Icon name="search" /> Проверить партию</Button>
    </form> : <div className="stack">
      <h3>Подтвердите {prepared.items.length} заявок</h3>
      <ul className="exchange-tools__item-list">{prepared.items.map((item, index) => <li key={`${index}:${item.cdk_code}`}><code>{item.cdk_code}</code><span>{prepared.emails[index]}</span><p className="field-hint">{describeExchangePlan(prepared.checks[index].plan_type).name} · {countryName(prepared.checks[index].country)} · {prepared.checks[index].valid ? 'Ключ доступен' : prepared.checks[index].pending ? 'Уже есть выполняющаяся задача' : prepared.checks[index].error || 'Ключ не готов к новой активации'}</p></li>)}</ul>
      <label className="checkbox-field"><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} disabled={busy} /><span>Я проверил ключи, аккаунты и регионы. Подтверждаю отправку партии; ранее принятые заявки проверяются по существующим задачам.</span></label>
      <div className="form-actions"><Button type="button" loading={busy} disabled={!confirmed || checking || remaining > 0 || disabled} onClick={() => void send()}><Icon name="arrow" /> Отправить партию</Button><Button type="button" variant="secondary" onClick={() => { setPrepared(null); setConfirmed(false); }} disabled={busy}>Изменить данные</Button></div>
    </div>}
    {remaining > 0 ? <p className="field-hint" role="status">Следующий запрос доступен через {remaining} сек.</p> : null}
    {error ? <Alert tone="error">{error}</Alert> : null}
    {receipt ? <div className="exchange-tools__results">
      <Alert tone="info">Партия {receipt.batch_id}: принято {receipt.accepted}, отклонено {receipt.rejected}, существующих задач {receipt.conflict}.{receipt.replayed ? ' Показан сохранённый ответ предыдущего запроса; новая партия не создана.' : ''}</Alert>
      <div className="table-wrap" tabIndex={0} aria-label="Результаты пакетной активации"><table className="results-table"><caption>Результат каждой заявки</caption><thead><tr><th scope="col">№ / заказ</th><th scope="col">Ключ</th><th scope="col">Результат</th><th scope="col">Задача</th><th scope="col">Подробности</th></tr></thead><tbody>{receipt.results.map(entry => <tr key={`${entry.index}:${entry.cdk_code}`}><td>{entry.index + 1}{entry.ref ? <><br />{entry.ref}</> : null}</td><td className="code">{entry.cdk_code}</td><td><span className={`exchange-tools__status exchange-tools__status--${entry.status}`}>{entry.status === 'accepted' ? 'Принята' : entry.status === 'conflict' ? entry.code === 'task_in_progress' ? 'Уже принята' : 'Есть существующая задача' : 'Отклонена'}</span></td><td className="code">{entry.task_id || '—'}{entry.task_status ? <p className="field-hint">{lookupMessage(statusLabels, entry.task_status) || 'Выполняется'}</p> : null}</td><td className="exchange-tools__detail">{entry.error || (entry.code === 'task_completed' ? 'Активация уже завершена. Повторная отправка не требуется.' : entry.code === 'task_state_changed' ? 'Состояние изменилось. Можно проверить ключ и повторить вручную.' : entry.status === 'rejected' ? 'Заявка отклонена поставщиком.' : entry.status === 'conflict' ? 'У ключа уже есть задача. Проверьте её состояние.' : 'Задача создана. Ожидайте результата.')}{entry.code ? <p className="field-hint">Код: {entry.code}</p> : null}</td></tr>)}</tbody></table></div>
    </div> : null}
    {attempt ? <Button type="button" variant="secondary" loading={checking} disabled={busy || remaining > 0} onClick={() => void queryProgress(attempt.codes)}><Icon name="refresh" /> Проверить задачи партии</Button> : null}
    {pollError ? <Alert tone="warning">{pollError}</Alert> : null}
    {tasks.length ? <TaskResults tasks={tasks} caption="Текущий статус задач партии" /> : null}
    {attempt && receipt && !uncertain ? <Button type="button" variant="ghost" disabled={busy || checking || remaining > 0} onClick={() => {
      if (busyRef.current || checkingRef.current) return;
      generation.current += 1; setAttempt(null); setReceipt(null); setTasks([]); tasksRef.current = [];
      setPrepared(null); setValue(''); setConfirmed(false); setError(''); setPollError('');
    }}>Начать новую партию</Button> : null}
  </div>;
}

export default function ExchangeTools({ configured, batchConfigured }: Props) {
  const id = useId();
  const [tab, setTab] = useState<Tab>('lookup');
  const tabs: { id: Tab; label: string }[] = [{ id: 'lookup', label: 'Поиск задач по ключам' }, { id: 'batch', label: 'Пакетная активация' }];
  function navigate(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? 1 : 1 - index;
    setTab(tabs[next].id); document.getElementById(`${id}-${tabs[next].id}`)?.focus();
  }
  return <section className="exchange-tools">
    <div className="tool-tabs exchange-tools__tabs" role="tablist" aria-label="Инструменты Exchange Station">{tabs.map((item, index) => <button id={`${id}-${item.id}`} key={item.id} type="button" className={`tool-tab${tab === item.id ? ' active' : ''}`} role="tab" aria-selected={tab === item.id} aria-controls={`${id}-${item.id}-panel`} tabIndex={tab === item.id ? 0 : -1} onClick={() => setTab(item.id)} onKeyDown={event => navigate(event, index)}>{item.label}</button>)}</div>
    <div id={`${id}-lookup-panel`} role="tabpanel" aria-labelledby={`${id}-lookup`} hidden={tab !== 'lookup'}><LookupTools configured={configured} /></div>
    <div id={`${id}-batch-panel`} role="tabpanel" aria-labelledby={`${id}-batch`} hidden={tab !== 'batch'}><BatchTools configured={configured} batchConfigured={batchConfigured} /></div>
  </section>;
}
