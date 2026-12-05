import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { jzGoogleApi, JzGoogleApiError, parseJzGoogleKeys } from '../lib/jzGoogleApi';
import type { JzGoogleBatchStatus, JzGoogleCardDetail, JzGoogleOperationStatus, JzGoogleVerification } from '../lib/jzGoogleTypes';
import { JzGoogleDetails, jzGoogleDate, jzGoogleErrorText, jzGoogleProduct, jzGoogleStatus } from './JzGoogleWorkspace';
import { Alert, Button, Icon } from './ui';
import './JzGoogle.css';

interface Props { configured: boolean; active: boolean; }
type Tab = 'verify' | 'details' | 'status' | 'manage';
const operationUnsafe = (state: JzGoogleOperationStatus | null) => state?.uncertain === true || Boolean(state?.operation && ['pending', 'uncertain', 'confirmation_required'].includes(state.operation.phase));

function useToolRequest(active: boolean) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [retryUntil, setRetryUntil] = useState(0);
  const [now, setNow] = useState(Date.now());
  const busyRef = useRef(false);
  const alive = useRef(true);
  const request = useRef<AbortController | null>(null);
  const retryAt = useRef(0);
  useEffect(() => { alive.current = true; return () => { alive.current = false; request.current?.abort(); }; }, []);
  useEffect(() => { if (!active) request.current?.abort(); }, [active]);
  useEffect(() => { if (!active || retryUntil <= Date.now()) { setNow(Date.now()); return; } const timer = window.setInterval(() => setNow(Date.now()), 1000); return () => window.clearInterval(timer); }, [active, retryUntil > now]);
  const remaining = Math.max(0, Math.ceil((retryUntil - now) / 1000));
  function failure(cause: unknown) {
    if (!alive.current || cause instanceof DOMException && cause.name === 'AbortError') return;
    setError(jzGoogleErrorText(cause));
    if (cause instanceof JzGoogleApiError && (cause.retryAfter !== null || cause.status === 429)) {
      retryAt.current = Math.max(retryAt.current, Date.now() + (cause.retryAfter ?? 60) * 1000);
      setRetryUntil(retryAt.current); setNow(Date.now());
    }
  }
  async function run<T>(job: (signal: AbortSignal) => Promise<T>, receive: (value: T) => void, mutation = false) {
    if (!active || busyRef.current || Date.now() < retryAt.current) return;
    busyRef.current = true; setBusy(true); setError('');
    const controller = new AbortController();
    // Mutations are never aborted when the tools panel is hidden.
    request.current = mutation ? null : controller;
    try { const value = await job(controller.signal); if (alive.current && (!controller.signal.aborted || mutation)) receive(value); }
    catch (cause) { failure(cause); throw cause; }
    finally { busyRef.current = false; request.current = null; if (alive.current) setBusy(false); }
  }
  return { busy, error, setError, remaining, run, alive };
}

function ToolFeedback({ error, remaining }: { error: string; remaining: number }) {
  return <>{error ? <Alert tone="error">{error}</Alert> : null}{remaining > 0 ? <Alert tone="warning">Пауза перед следующим запросом: {remaining} сек.</Alert> : null}</>;
}

function VerifyTool({ configured, active }: Props) {
  const id = useId();
  const [key, setKey] = useState('');
  const [result, setResult] = useState<{ key: string; verification: JzGoogleVerification; operation: JzGoogleOperationStatus } | null>(null);
  const { busy, error, remaining, run } = useToolRequest(active);
  async function submit(event: FormEvent) {
    event.preventDefault(); if (!configured || !key.trim()) return;
    const submittedKey = key.trim();
    try { await run(async signal => {
      const [verification, operation] = await Promise.all([jzGoogleApi.verify(submittedKey, signal), jzGoogleApi.operationStatus(submittedKey, signal)]);
      return { key: submittedKey, verification, operation };
    }, setResult); } catch { /* Feedback is shown by the request helper. */ }
  }
  return <div className="stack">
    <form className="stack" onSubmit={submit}>
      <p>Проверьте ключ JZ Google, включая ключи старого формата. Вставьте сам ключ целиком.</p>
      <label htmlFor={`${id}-key`}>Ключ</label><input id={`${id}-key`} className="input code" value={key} onChange={event => { setKey(event.target.value); setResult(null); }} autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={200} disabled={!configured || busy} />
      <Button type="submit" loading={busy} disabled={!configured || !active || remaining > 0 || !key.trim()}><Icon name="search" /> Проверить ключ</Button>
    </form>
    <ToolFeedback error={error} remaining={remaining} />
    {result ? <div className="jz-google__detail"><dl className="summary-list"><div><dt>Ключ</dt><dd className="code">{result.key}</dd></div><div><dt>Статус</dt><dd>{jzGoogleStatus(result.verification.status)}</dd></div><div><dt>Тариф</dt><dd>{jzGoogleProduct(result.verification.productId)}</dd></div><div><dt>Валиден по ответу поставщика</dt><dd>{result.verification.valid ? 'Да' : 'Нет'}</dd></div></dl>
      {result.verification.message ? <p>{result.verification.message}</p> : null}
      <p className="field-hint">{result.verification.valid && result.verification.status === 0 && result.verification.productId === 'oai.chatgpt.plus' && !operationUnsafe(result.operation) ? 'Ключ подходит для новой активации Plus. Откройте основной экран активации.' : 'Этот результат не разрешает новую активацию. Для привязанных, использованных и ожидающих ключей сначала проверьте подробности.'}</p>
      {operationUnsafe(result.operation) ? <Alert tone="warning">Есть незавершённая или неподтверждённая операция. Повторная отправка запрещена; проверяйте состояние исходной операции.</Alert> : null}
    </div> : null}
  </div>;
}

function BatchTool({ configured, active, compact }: Props & { compact: boolean }) {
  const id = useId();
  const [value, setValue] = useState('');
  const [details, setDetails] = useState<JzGoogleCardDetail[] | null>(null);
  const [statuses, setStatuses] = useState<JzGoogleBatchStatus[] | null>(null);
  const { busy, error, setError, remaining, run } = useToolRequest(active);
  async function submit(event: FormEvent) {
    event.preventDefault(); if (!configured) return;
    try {
      const keys = parseJzGoogleKeys(value);
      if (compact) await run(signal => jzGoogleApi.batchStatus(keys, signal), setStatuses);
      else await run(signal => jzGoogleApi.query(keys, signal), setDetails);
    } catch (cause) { setError(jzGoogleErrorText(cause)); }
  }
  return <div className="stack">
    <form className="stack" onSubmit={submit}>
      <p>{compact ? 'Краткая проверка ключей Google. Сервисный ID доступен в разделе «Подробности ключей».' : 'Подробности от 1 до 100 ключей: состояние, канал, тариф, email, Account ID и время использования.'}</p>
      <label htmlFor={`${id}-keys`}>Ключи, по одному на строку</label><textarea id={`${id}-keys`} className="textarea code" value={value} onChange={event => setValue(event.target.value)} autoComplete="off" autoCapitalize="none" spellCheck={false} rows={6} maxLength={21_000} disabled={!configured || busy} />
      <p className="field-hint">Можно разделять строки запятыми или точкой с запятой. Пробелы внутри ключа недопустимы.</p>
      <Button type="submit" loading={busy} disabled={!configured || !active || remaining > 0 || !value.trim()}><Icon name="search" /> {compact ? 'Проверить краткие статусы' : 'Получить подробности'}</Button>
    </form>
    <ToolFeedback error={error} remaining={remaining} />
    {details ? <div className="jz-google__results">{details.map(detail => <JzGoogleDetails key={detail.key} detail={detail} />)}</div> : null}
    {statuses ? <><p className="field-hint">Время приведено к часовому поясу вашего устройства. Исходное время этого отчёта — UTC. Признак валидности в кратком отчёте не разрешает активацию.</p><div className="table-wrap" tabIndex={0} aria-label="Краткие статусы ключей"><table className="results-table"><caption>Краткие статусы JZ Google</caption><thead><tr><th scope="col">Ключ</th><th scope="col">Статус</th><th scope="col">Email</th><th scope="col">Использован</th></tr></thead><tbody>{statuses.map(item => <tr key={item.cardKey}><td className="code">{item.cardKey}</td><td>{jzGoogleStatus(item.status)}</td><td>{item.externalEmail || 'Не записан'}</td><td>{jzGoogleDate(item.usedTime, true)}</td></tr>)}</tbody></table></div></> : null}
  </div>;
}

interface CheckedKey { key: string; verification: JzGoogleVerification; state: JzGoogleOperationStatus; }

function ManageTool({ configured, active }: Props) {
  const id = useId();
  const [key, setKey] = useState('');
  const [checked, setChecked] = useState<CheckedKey | null>(null);
  const [action, setAction] = useState<'recycle' | 'cancel-queue'>('recycle');
  const [confirmed, setConfirmed] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [replacement, setReplacement] = useState('');
  const [saved, setSaved] = useState(false);
  const [notice, setNotice] = useState('');
  const attemptedOperation = useRef<{ kind: 'recycle' | 'cancel-queue'; previous: string | undefined } | null>(null);
  const { busy, error, setError, remaining, run, alive } = useToolRequest(active);
  const inputLocked = busy || uncertain || operationUnsafe(checked?.state ?? null) || Boolean(replacement && !saved);
  const noOperation = Boolean(checked && !operationUnsafe(checked.state) && !uncertain);
  const recyclable = noOperation && checked?.verification.valid === true && checked.verification.status === 0 && ['oai.chatgpt.plus', 'oai.chatgpt.prolite', 'oai.chatgpt.pro'].includes(checked.verification.productId || '') && !replacement;
  const cancellable = noOperation && checked?.verification.status === 3 && ['oai.chatgpt.plus', 'oai.chatgpt.prolite', 'oai.chatgpt.pro'].includes(checked.verification.productId || '') && !replacement;

  async function check(event?: FormEvent) {
    event?.preventDefault(); if (!configured || !key.trim()) return;
    const submittedKey = key.trim();
    try {
      await run(async signal => {
        const [verification, state] = await Promise.all([jzGoogleApi.verify(submittedKey, signal), jzGoogleApi.operationStatus(submittedKey, signal)]);
        let newCardKey: string | undefined;
        if (state.operation?.kind === 'recycle' && state.operation.phase === 'succeeded') newCardKey = (await jzGoogleApi.recycleResult(submittedKey, signal)).newCardKey;
        return { key: submittedKey, verification, state, newCardKey };
      }, result => {
        setChecked(result); setConfirmed(false);
        if (result.state.uncertain) setUncertain(true);
        else if (result.state.operation?.phase === 'rejected' && result.state.operation.kind === attemptedOperation.current?.kind
          && result.state.operation.updatedAt !== attemptedOperation.current.previous) setUncertain(false);
        if (result.newCardKey) { setUncertain(false); setReplacement(result.newCardKey); setNotice('Восстановлен сохранённый результат замены ключа. Сохраните новый ключ.'); }
        else if (result.state.operation?.kind === 'cancel-queue' && result.state.operation.phase === 'succeeded') { setUncertain(false); setNotice('Сервер сохранил подтверждение отмены исторической очереди.'); }
        else setNotice('Состояние ключа проверено.');
      });
    } catch { /* Read errors never authorize a mutation. */ }
  }

  async function mutate() {
    if (!configured || !checked || !confirmed || uncertain || !(action === 'recycle' ? recyclable : cancellable)) return;
    const chosen = checked.key;
    let sent = false;
    setNotice('');
    try {
      await run(async signal => {
        const [verification, state] = await Promise.all([jzGoogleApi.verify(chosen, signal), jzGoogleApi.operationStatus(chosen, signal)]);
        if (operationUnsafe(state) || verification.uncertain) throw new Error('У ключа уже есть неподтверждённая операция. Сначала проверьте её состояние.');
        if (action === 'cancel-queue' && verification.status !== 3) throw new Error('Проверка больше не подтверждает историческую очередь (статус 3). Отмена не отправлена.');
        if (action === 'recycle' && (!verification.valid || verification.status !== 0)) throw new Error('Ключ больше не подтверждён как неиспользованный. Замена не отправлена.');
        attemptedOperation.current = { kind: action, previous: state.operation?.updatedAt };
        sent = true;
        if (action === 'recycle') return { newCardKey: (await jzGoogleApi.recycle(chosen, true)).newCardKey };
        await jzGoogleApi.cancelQueue(chosen, true);
        return { cancelled: true };
      }, result => {
        setConfirmed(false);
        if ('newCardKey' in result && result.newCardKey) {
          setReplacement(result.newCardKey); setSaved(false); setNotice('Замена подтверждена. Новый ключ сохранён на сервере; скопируйте его или скачайте файл. Старый ключ больше не действует.');
          setChecked(previous => previous ? { ...previous, state: { operation: { kind: 'recycle', phase: 'succeeded', updatedAt: new Date().toISOString() }, uncertain: false } } : null);
        } else { setNotice('Историческая очередь отменена. Перед дальнейшими действиями проверьте ключ заново.'); setChecked(null); }
      }, true);
    } catch (cause) {
      if (!alive.current) return;
      setConfirmed(false);
      if (sent && (!(cause instanceof JzGoogleApiError) || cause.uncertain)) {
        setUncertain(true);
        setNotice(action === 'recycle' ? 'Замена могла выполниться. Проверяйте сохранённый результат по этому старому ключу. Повторная замена запрещена.' : 'Отмена могла выполниться. Доступна проверка исходной операции; повторная отмена запрещена.');
      }
      setChecked(previous => previous ? { ...previous, state: { ...previous.state, ...(sent && (!(cause instanceof JzGoogleApiError) || cause.uncertain) ? { uncertain: true } : {}) } } : null);
    }
  }

  async function copy() {
    try { await navigator.clipboard.writeText(replacement); setNotice('Новый ключ скопирован. Сохраните его в надёжном месте.'); }
    catch { setError('Копирование недоступно. Выделите новый ключ вручную или скачайте файл.'); }
  }
  function download() {
    const url = URL.createObjectURL(new Blob([`${replacement}\n`], { type: 'text/plain;charset=utf-8' }));
    const link = document.createElement('a'); link.href = url; link.download = 'jz-google-new-key.txt'; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000); setNotice('Файл с новым ключом подготовлен. Убедитесь, что он сохранён.');
  }
  return <div className="stack">
    <p>Замена уничтожает старый ключ. Отмена доступна только для подтверждённой исторической очереди и не останавливает выполняющуюся активацию.</p>
    <form className="stack" onSubmit={check}>
      <label htmlFor={`${id}-key`}>Исходный ключ</label><input id={`${id}-key`} className="input code" value={key} onChange={event => { setKey(event.target.value); setChecked(null); setConfirmed(false); setNotice(''); setReplacement(''); setSaved(false); }} autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={200} disabled={!configured || inputLocked} />
      <Button type="submit" variant="secondary" loading={busy} disabled={!configured || !active || remaining > 0 || !key.trim()}><Icon name="search" /> Проверить ключ и исходную операцию</Button>
    </form>
    <ToolFeedback error={error} remaining={remaining} />
    {notice ? <Alert tone={replacement ? 'success' : 'info'}>{notice}</Alert> : null}
    {uncertain || operationUnsafe(checked?.state ?? null) ? <Alert tone="warning">Для ключа есть незавершённая или неподтверждённая операция. Доступна только проверка; повторная замена и отмена заблокированы. Если сохранённого результата нет, обратитесь к продавцу с исходным ключом.</Alert> : null}
    {checked ? <dl className="summary-list"><div><dt>Проверенный ключ</dt><dd className="code">{checked.key}</dd></div><div><dt>Статус</dt><dd>{jzGoogleStatus(checked.verification.status)}</dd></div><div><dt>Тариф</dt><dd>{jzGoogleProduct(checked.verification.productId)}</dd></div></dl> : null}
    <div className="stack" hidden={!checked || Boolean(replacement)}>
      <label htmlFor={`${id}-action`}>Действие с ключом</label><select id={`${id}-action`} value={action} disabled={!active || busy || uncertain || operationUnsafe(checked?.state ?? null)} onChange={event => { setAction(event.target.value as typeof action); setConfirmed(false); }}><option value="recycle">Уничтожить старый ключ и получить новый</option><option value="cancel-queue">Отменить историческую очередь</option></select>
      {action === 'recycle' ? <p className="field-hint">Замена доступна после проверки неиспользованного ключа. Убедитесь, что ни одна активация этим ключом не выполняется на другом сайте. При тайм-ауте новая замена не отправляется.</p> : <p className="field-hint">Отмена разрешена только для статуса 3 «Историческая очередь». Текущую активацию отменить этим действием нельзя.</p>}
      {action === 'recycle' && !recyclable || action === 'cancel-queue' && !cancellable ? <Alert tone="warning">Текущее состояние ключа не разрешает выбранное действие.</Alert> : null}
      <label className="jz-google__checkbox"><input type="checkbox" checked={confirmed} disabled={!active || busy || !(action === 'recycle' ? recyclable : cancellable)} onChange={event => setConfirmed(event.target.checked)} /><span>{action === 'recycle' ? 'Подтверждаю, что незавершённых активаций нет, и разрешаю уничтожить старый ключ с выдачей нового.' : 'Я подтверждаю отмену именно исторической очереди для проверенного ключа.'}</span></label>
      <Button type="button" variant="danger" loading={busy} disabled={!configured || !active || !confirmed || remaining > 0 || !(action === 'recycle' ? recyclable : cancellable)} onClick={() => void mutate()}>{action === 'recycle' ? 'Уничтожить ключ и выдать новый' : 'Подтвердить отмену исторической очереди'}</Button>
    </div>
    <div className="stack jz-google__replacement" hidden={!replacement}>
      <h3>Новый ключ</h3><output className="jz-google__new-key code" aria-label="Новый ключ">{replacement}</output>
      <div className="form-actions"><Button type="button" variant="secondary" onClick={() => void copy()} disabled={!active}><Icon name="copy" /> Скопировать</Button><Button type="button" variant="secondary" onClick={download} disabled={!active}>Скачать ключ</Button></div>
      <label className="jz-google__checkbox"><input type="checkbox" checked={saved} disabled={!active} onChange={event => setSaved(event.target.checked)} /><span>Я сохранил новый ключ в надёжном месте.</span></label>
      <p className="field-hint">Сохранённый результат можно восстановить на этом сайте, проверив исходный старый ключ.</p>
    </div>
  </div>;
}

export default function JzGoogleTools({ configured, active }: Props) {
  const id = useId();
  const [tab, setTab] = useState<Tab>('verify');
  const tabs: { value: Tab; label: string }[] = [{ value: 'verify', label: 'Проверка ключа' }, { value: 'details', label: 'Подробности ключей' }, { value: 'status', label: 'Краткие статусы' }, { value: 'manage', label: 'Замена и очередь' }];
  function navigate(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
    setTab(tabs[next].value); document.getElementById(`${id}-${tabs[next].value}`)?.focus();
  }
  return <section className="card-panel jz-google jz-google__tools">
    <div className="jz-google__heading"><h2>Инструменты JZ Google</h2><span className="field-hint">Ключи и состояние активаций</span></div>
    {!configured ? <Alert tone="info">Поставщик ещё не подключён на сервере. Инструменты станут доступны после подключения.</Alert> : null}
    <div className="tool-tabs jz-google__tabs" role="tablist" aria-label="Инструменты JZ Google">{tabs.map((item, index) => <button id={`${id}-${item.value}`} key={item.value} type="button" className={`tool-tab${tab === item.value ? ' active' : ''}`} role="tab" aria-selected={tab === item.value} aria-controls={`${id}-${item.value}-panel`} tabIndex={tab === item.value ? 0 : -1} onClick={() => setTab(item.value)} onKeyDown={event => navigate(event, index)}>{item.label}</button>)}</div>
    <div id={`${id}-verify-panel`} role="tabpanel" aria-labelledby={`${id}-verify`} hidden={tab !== 'verify'}><VerifyTool configured={configured} active={active && tab === 'verify'} /></div>
    <div id={`${id}-details-panel`} role="tabpanel" aria-labelledby={`${id}-details`} hidden={tab !== 'details'}><BatchTool configured={configured} active={active && tab === 'details'} compact={false} /></div>
    <div id={`${id}-status-panel`} role="tabpanel" aria-labelledby={`${id}-status`} hidden={tab !== 'status'}><BatchTool configured={configured} active={active && tab === 'status'} compact /></div>
    <div id={`${id}-manage-panel`} role="tabpanel" aria-labelledby={`${id}-manage`} hidden={tab !== 'manage'}><ManageTool configured={configured} active={active && tab === 'manage'} /></div>
  </section>;
}
