import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { partnerApi, PartnerApiError } from '../lib/partnerApi';
import { Alert, Button } from './ui';

interface Props {
  configured: boolean;
  active: boolean;
}

interface SavedActivation {
  id: string;
  status: string;
  created_at?: string;
}

type Result =
  | { kind: 'ping' }
  | { kind: 'plans'; plans: { product: string; plan: string }[] }
  | { kind: 'lookup'; item: SavedActivation }
  | { kind: 'history'; items: SavedActivation[]; cursor?: string }
  | { kind: 'batch'; items: (SavedActivation | null)[] };

const tabs = [
  { id: 'lookup', label: 'Поиск по CDK' },
  { id: 'connection', label: 'Тарифы и связь' },
  { id: 'admin', label: 'Инструменты администратора' },
] as const;

export default function PartnerTools({ configured, active }: Props) {
  const id = useId();
  const [tab, setTab] = useState<(typeof tabs)[number]['id']>('lookup');
  const [code, setCode] = useState('');
  const [token, setToken] = useState('');
  const [batchField, setBatchField] = useState<'ids' | 'request_keys'>('ids');
  const [batchInput, setBatchInput] = useState('');
  const [result, setResult] = useState<Result | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [retryAt, setRetryAt] = useState(0);
  const request = useRef<AbortController | null>(null);

  useEffect(() => () => {
    request.current?.abort();
  }, []);

  useEffect(() => {
    if (active && configured) return;
    request.current?.abort();
    request.current = null;
    setBusy(false);
    setCode('');
    setToken('');
    setBatchInput('');
    setResult(null);
    setError('');
  }, [active, configured]);

  useEffect(() => {
    if (!retryAt) return;
    const timer = window.setTimeout(() => setRetryAt(0), Math.max(0, retryAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [retryAt]);

  async function run(read: (signal: AbortSignal) => Promise<Result>, lookup = false, preserveResult = false) {
    if (!configured || !active || request.current || Date.now() < retryAt) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    if (!preserveResult) setResult(null);
    try {
      const next = await read(controller.signal);
      if (!controller.signal.aborted) setResult(next);
    } catch (failure) {
      if (controller.signal.aborted) return;
      const status = failure instanceof PartnerApiError ? failure.status : undefined;
      if (failure instanceof PartnerApiError && failure.retryAfter) {
        setRetryAt(Date.now() + failure.retryAfter * 1000);
      }
      if (lookup && status === 404) setError('Активация по этому коду не найдена.');
      else if (status === 401 || status === 403) setError('Доступ к операции запрещён.');
      else if (status === 429) setError('Слишком много запросов. Повторите позже.');
      else setError('Не удалось выполнить запрос. Повторите позже.');
    } finally {
      if (request.current === controller && !controller.signal.aborted) {
        request.current = null;
        setBusy(false);
      }
    }
  }

  function lookup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = code.trim();
    if (!value || /[\r\n\0]/.test(value) || new TextEncoder().encode(value).length > 8192
      || new TextEncoder().encode(JSON.stringify({ code: value })).length > 16384) {
      setResult(null);
      setError('Проверьте формат CDK. Допускается до 8192 байт без переносов строк, общий размер запроса ограничен 16 КиБ.');
      return;
    }
    void run(async signal => ({ kind: 'lookup', item: (await partnerApi.byCode(value, { signal })).data }), true);
  }

  function history(cursor?: string) {
    if (!token.trim()) return;
    void run(async signal => {
      const { data: page } = await partnerApi.history({ adminToken: token.trim(), cursor, signal });
      return { kind: 'history', items: page.items.filter(item => item != null), cursor: page.next_cursor };
    }, false, Boolean(cursor));
  }

  function batch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!token.trim()) return;
    const entries = batchInput.trim().split(/[\s,]+/).filter(Boolean);
    const valid = batchField === 'ids' ? /^[a-f0-9]{32}$/ : /^[A-Za-z0-9_-]{16,80}$/;
    if (!entries.length || entries.length > 100 || entries.some(entry => !valid.test(entry))) {
      setResult(null);
      setError(batchField === 'ids'
        ? 'Введите от 1 до 100 ID. Каждый ID состоит из 32 строчных шестнадцатеричных символов.'
        : 'Введите от 1 до 100 ключей запроса. Допустимы латинские буквы, цифры, дефисы и подчёркивания. Длина ключа от 16 до 80 символов.');
      return;
    }
    const body = batchField === 'ids' ? { ids: entries } : { request_keys: entries };
    void run(async signal => ({ kind: 'batch', items: (await partnerApi.query(body, { adminToken: token.trim(), signal })).data.items }));
  }

  const disabled = !configured || !active || busy || retryAt > 0;
  const adminDisabled = disabled || !token.trim();

  return (
    <section className="card-panel stack" aria-labelledby={`${id}-heading`} aria-busy={busy || undefined} hidden={!active}>
      <h2 id={`${id}-heading`}>Инструменты активации ChatGPT</h2>
      {!configured && <Alert tone="warning">Поставщик пока не подключён.</Alert>}
      <div className="tool-tabs" role="group" aria-label="Инструменты активации">
        {tabs.map(item => (
          <button key={item.id} type="button" className={`tool-tab${tab === item.id ? ' active' : ''}`}
            aria-pressed={tab === item.id} disabled={busy} onClick={() => {
              if (tab === item.id) return;
              setTab(item.id);
              setCode('');
              setToken('');
              setBatchInput('');
              setResult(null);
              setError('');
            }}>{item.label}</button>
        ))}
      </div>
      <div className="tool-panel stack">
        {tab === 'lookup' && (
          <form onSubmit={lookup}>
            <div className="field">
              <label htmlFor={`${id}-code`}>Код активации (CDK)</label>
              <input className="input" id={`${id}-code`} type="password" autoComplete="off" required maxLength={8192}
                value={code} disabled={disabled} onChange={event => {
                  setCode(event.target.value);
                  setResult(null);
                  setError('');
                }} />
              <p className="field-hint">Поиск показывает сохранённый статус исходной активации.</p>
            </div>
            <Button type="submit" disabled={disabled || !code.trim()} loading={busy}>Найти активацию</Button>
          </form>
        )}
        {tab === 'connection' && (
          <div className="form-actions">
            <Button type="button" disabled={disabled} onClick={() => void run(async signal => {
              const { data: ping } = await partnerApi.ping({ signal });
              if (!ping.ok) throw new Error();
              return { kind: 'ping' };
            })}>Проверить подключение</Button>
            <Button type="button" variant="secondary" disabled={disabled} onClick={() => void run(async signal => ({
              kind: 'plans', plans: (await partnerApi.plans({ signal })).data.plans,
            }))}>Показать тарифы</Button>
          </div>
        )}
        {tab === 'admin' && (
          <>
            <div className="field">
              <label htmlFor={`${id}-token`}>Токен администратора</label>
              <input className="input" id={`${id}-token`} type="password" autoComplete="off" disabled={disabled} value={token}
                onChange={event => {
                  setToken(event.target.value);
                  setResult(null);
                  setError('');
                }} />
            </div>
            <div className="form-actions">
              <Button type="button" disabled={adminDisabled} onClick={() => history()}>Показать историю</Button>
              {result?.kind === 'history' && result.cursor && (
                <Button type="button" variant="secondary" disabled={adminDisabled}
                  onClick={() => history(result.cursor)}>Следующая страница</Button>
              )}
            </div>
            <form onSubmit={batch}>
              <div className="field">
                <label htmlFor={`${id}-batch-field`}>Тип пакетного поиска</label>
                <select className="input" id={`${id}-batch-field`} disabled={adminDisabled} value={batchField} onChange={event => {
                  setBatchField(event.target.value === 'ids' ? 'ids' : 'request_keys');
                  setBatchInput('');
                  setResult(null);
                  setError('');
                }}>
                  <option value="ids">ID активаций</option>
                  <option value="request_keys">Ключи запросов (Idempotency-Key)</option>
                </select>
              </div>
              <div className="field">
                <label htmlFor={`${id}-batch`}>Значения для поиска</label>
                <textarea className="textarea" id={`${id}-batch`} rows={4} maxLength={16384} disabled={adminDisabled}
                  aria-describedby={`${id}-batch-hint`} value={batchInput} onChange={event => {
                    setBatchInput(event.target.value);
                    setResult(null);
                    setError('');
                  }} />
                <p id={`${id}-batch-hint`} className="field-hint">До 100 значений через пробел, запятую или перенос строки.</p>
              </div>
              <Button type="submit" variant="secondary" disabled={adminDisabled || !batchInput.trim()}>Выполнить пакетный поиск</Button>
            </form>
          </>
        )}
        {retryAt > 0 && <Alert tone="warning">Повторный запрос будет доступен после паузы.</Alert>}
        {busy && <Alert>Выполняется запрос…</Alert>}
        {error && <Alert tone="error">{error}</Alert>}
        {result?.kind === 'ping' && <Alert tone="success">Подключение работает.</Alert>}
        {result?.kind === 'plans' && (
          result.plans.length ? <ul aria-label="Тарифы поставщика">
            {result.plans.map(({ product, plan }, index) => <li key={index}>{product} · {plan}</li>)}
          </ul> : <Alert>Список тарифов пуст.</Alert>
        )}
        {result?.kind === 'lookup' && <Alert><ActivationDetails item={result.item} /></Alert>}
        {result?.kind === 'history' && (
          result.items.length ? <ul aria-label="История активаций">
            {result.items.map(item => <li key={item.id}><ActivationDetails item={item} /></li>)}
          </ul> : <Alert>На этой странице нет активаций.</Alert>
        )}
        {result?.kind === 'batch' && <ol aria-label="Результаты пакетного поиска">
          {result.items.map((item, index) => <li key={index}>
            {item ? <ActivationDetails item={item} /> : 'Запись не найдена или недоступна.'}
          </li>)}
        </ol>}
      </div>
    </section>
  );
}

function ActivationDetails({ item }: { item: SavedActivation }) {
  return <>
    <span>ID активации <span className="code">{item.id}</span></span>
    {' · '}<span>Статус <span className="code">{item.status}</span></span>
    {item.created_at && <> · <time dateTime={item.created_at}>{item.created_at}</time></>}
  </>;
}
