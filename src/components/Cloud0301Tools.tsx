import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { cloud0301Api, Cloud0301ApiError, cloud0301PlanName, parseCloud0301List } from '../lib/cloud0301Api';
import type { Cloud0301Capacity, Cloud0301Order, Cloud0301Ping, Cloud0301Verification } from '../lib/cloud0301Types';
import { Cloud0301OrderDetails } from './Cloud0301Workspace';
import { Alert, Button, Icon } from './ui';
import './Cloud0301.css';

interface Props { configured: boolean; active?: boolean; }
type Tab = 'lookup' | 'batch' | 'connection';
type Lookup = 'key' | 'order' | 'client';
const errorText = (failure: unknown) => failure instanceof Error ? failure.message : 'Не удалось выполнить запрос.';

export default function Cloud0301Tools({ configured, active = true }: Props) {
  const id = useId();
  const [tab, setTab] = useState<Tab>('lookup');
  const [method, setMethod] = useState<Lookup>('key');
  const [key, setKey] = useState('');
  const [orderId, setOrderId] = useState('');
  const [keys, setKeys] = useState('');
  const [orderIds, setOrderIds] = useState('');
  const [clientIds, setClientIds] = useState('');
  const [orders, setOrders] = useState<Cloud0301Order[] | null>(null);
  const [verification, setVerification] = useState<Cloud0301Verification | null>(null);
  const [notFound, setNotFound] = useState<string[]>([]);
  const [capacity, setCapacity] = useState<Cloud0301Capacity | null>(null);
  const [ping, setPing] = useState<Cloud0301Ping | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [retryUntil, setRetryUntil] = useState(0);
  const [now, setNow] = useState(Date.now());
  const alive = useRef(true);
  const busyRef = useRef(false);
  const revision = useRef(0);
  const controller = useRef<AbortController | null>(null);
  const retryAt = useRef(0);

  useEffect(() => { alive.current = true; return () => { alive.current = false; revision.current += 1; controller.current?.abort(); }; }, []);
  useEffect(() => {
    if (!active) { revision.current += 1; controller.current?.abort(); busyRef.current = false; setBusy(false); }
  }, [active]);
  useEffect(() => { if (!retryUntil) return; const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, [retryUntil]);

  const remaining = Math.max(0, Math.ceil((retryUntil - now) / 1000));
  const disabled = !configured || !active || busy || remaining > 0;

  function changeTab(next: Tab) {
    if (busyRef.current) return;
    revision.current += 1; setTab(next); setError(''); setOrders(null); setVerification(null); setNotFound([]);
  }

  async function run<T>(read: (signal: AbortSignal) => Promise<T>, commit: (value: T) => void) {
    if (!configured || !active || busyRef.current || Date.now() < retryAt.current) return;
    busyRef.current = true; setBusy(true); setError('');
    const version = ++revision.current;
    const request = new AbortController(); controller.current = request;
    try {
      const result = await read(request.signal);
      if (!alive.current || request.signal.aborted || version !== revision.current) return;
      commit(result);
    } catch (failure) {
      if (!alive.current || request.signal.aborted || version !== revision.current) return;
      setError(errorText(failure));
      if (failure instanceof Cloud0301ApiError && failure.retryAfter !== null) {
        retryAt.current = Date.now() + failure.retryAfter * 1000; setRetryUntil(retryAt.current); setNow(Date.now());
      }
    } finally {
      if (alive.current && version === revision.current) { busyRef.current = false; setBusy(false); controller.current = null; }
    }
  }

  function lookup(event: FormEvent) {
    event.preventDefault();
    if (disabled) return;
    const cdk = key.trim();
    if (!cdk || cdk.length > 2048) { setError('Вставьте полный ключ активации, не более 2048 символов.'); return; }
    if (method !== 'key' && !orderId.trim()) { setError('Введите номер заказа.'); return; }
    setOrders(null); setVerification(null); setNotFound([]);
    if (method === 'key') void run(signal => cloud0301Api.verify(cdk, signal), value => { setVerification(value); setOrders(value.order ? [value.order] : []); });
    else void run(signal => method === 'order' ? cloud0301Api.lookupOrder(cdk, orderId.trim(), signal)
      : cloud0301Api.lookupClientOrder(cdk, orderId.trim(), signal), value => setOrders([value.order]));
  }

  function batch(event: FormEvent) {
    event.preventDefault();
    if (disabled) return;
    try {
      const order_ids = parseCloud0301List(orderIds);
      const client_order_ids = parseCloud0301List(clientIds);
      const cdk_codes = parseCloud0301List(keys);
      if (!order_ids.length && !client_order_ids.length) throw new Error('Укажите хотя бы один номер заказа.');
      if (order_ids.length + client_order_ids.length > 100) throw new Error('Всего допускается не более 100 номеров в двух списках.');
      if (!cdk_codes.length) throw new Error('Укажите ключи активации для подтверждения доступа к заказам.');
      if (cdk_codes.some(cdk => cdk.length > 2048)) throw new Error('Ключ не должен превышать 2048 символов.');
      setOrders(null); setVerification(null); setNotFound([]);
      void run(signal => cloud0301Api.queryOrders({ order_ids, client_order_ids, cdk_codes }, signal), value => { setOrders(value.orders); setNotFound(value.not_found); });
    } catch (failure) { setError(errorText(failure)); }
  }

  return <section className="card-panel cloud0301 cloud0301__tools" aria-busy={busy || undefined}>
    <div className="cloud0301__tools-heading"><h2>Заказы и доступность ChatGPT</h2></div>
    {!configured ? <Alert tone="warning">Поставщик пока не подключён.</Alert> : null}
    <div className="tool-tabs" role="tablist" aria-label="Инструменты ChatGPT">{([['lookup', 'Найти заказ'], ['batch', 'Пакетная проверка'], ['connection', 'Тарифы и связь']] as const).map(([value, label]) => <button key={value} type="button" className={`tool-tab ${tab === value ? 'active' : ''}`} role="tab" aria-selected={tab === value} aria-controls={`${id}-${value}`} id={`${id}-${value}-tab`} disabled={busy} onClick={() => changeTab(value)}>{label}</button>)}</div>
    {error ? <Alert tone="error">{error}</Alert> : null}{remaining ? <Alert tone="warning">Проверка доступна через {remaining} сек.</Alert> : null}
    <div role="tabpanel" id={`${id}-${tab}`} aria-labelledby={`${id}-${tab}-tab`}>
      {tab === 'lookup' ? <form className="cloud0301__tool-form" onSubmit={lookup}>
        <label htmlFor={`${id}-method`}>Способ поиска</label><select id={`${id}-method`} value={method} disabled={busy} onChange={event => { setMethod(event.target.value as Lookup); setOrders(null); setVerification(null); setError(''); }}><option value="key">По ключу активации</option><option value="order">По номеру поставщика</option><option value="client">По номеру заказа сайта</option></select>
        <label htmlFor={`${id}-key`}>Ключ активации для доступа к заказу</label><input className="input" id={`${id}-key`} value={key} onChange={event => { setKey(event.target.value); setOrders(null); setVerification(null); }} maxLength={2048} autoComplete="off" spellCheck={false} disabled={busy} />
        {method !== 'key' ? <><label htmlFor={`${id}-order-id`}>{method === 'order' ? 'Номер поставщика' : 'Номер заказа сайта'}</label><input className="input" id={`${id}-order-id`} value={orderId} onChange={event => { setOrderId(event.target.value); setOrders(null); }} maxLength={128} autoComplete="off" spellCheck={false} disabled={busy} /></> : null}
        <p className="field-hint">Просмотр доступен для заказов, созданных на этом сайте с указанным ключом.</p><Button type="submit" loading={busy} disabled={disabled}><Icon name="search" /> Найти и обновить заказ</Button>
      </form> : tab === 'batch' ? <form className="cloud0301__tool-form" onSubmit={batch}>
        <p className="field-hint">Введите значения по одному в строке. В двух списках допускается до 100 номеров всего. Для доступа укажите ключи этих заказов.</p>
        <div className="cloud0301__columns"><div><label htmlFor={`${id}-order-ids`}>Номера поставщика</label><textarea className="textarea" id={`${id}-order-ids`} rows={4} value={orderIds} onChange={event => { setOrderIds(event.target.value); setOrders(null); setNotFound([]); }} disabled={busy} autoComplete="off" spellCheck={false} maxLength={20_000} /></div><div><label htmlFor={`${id}-client-ids`}>Номера заказов сайта</label><textarea className="textarea" id={`${id}-client-ids`} rows={4} value={clientIds} onChange={event => { setClientIds(event.target.value); setOrders(null); setNotFound([]); }} disabled={busy} autoComplete="off" spellCheck={false} maxLength={20_000} /></div></div>
        <label htmlFor={`${id}-keys`}>Ключи активации этих заказов</label><textarea className="textarea" id={`${id}-keys`} rows={4} value={keys} onChange={event => { setKeys(event.target.value); setOrders(null); setNotFound([]); }} disabled={busy} autoComplete="off" spellCheck={false} maxLength={220_000} />
        <Button type="submit" loading={busy} disabled={disabled}><Icon name="search" /> Проверить заказы</Button>
      </form> : <div className="stack">
        <p>Проверьте доступность тарифов и соединение с поставщиком.</p><div className="form-actions"><Button loading={busy} disabled={disabled} onClick={() => void run(signal => cloud0301Api.capacity(signal), setCapacity)}><Icon name="refresh" /> Доступность тарифов</Button><Button variant="secondary" loading={busy} disabled={disabled} onClick={() => void run(signal => cloud0301Api.ping(signal), setPing)}><Icon name="globe" /> Проверить связь</Button></div>
        {capacity ? <><Alert tone={capacity.paused || !capacity.available ? 'warning' : 'success'}>{capacity.paused ? 'Поставщик приостановил активации по всем тарифам.' : capacity.available ? 'Поставщик принимает заказы.' : 'Активации сейчас недоступны.'}</Alert><div className="cloud0301__capacity">{Object.entries(capacity.plans).map(([plan, status]) => <span key={plan}>{cloud0301PlanName(plan)}: <strong>{status === 'ok' ? 'Доступен' : status === 'low' ? 'Заканчивается' : 'Недоступен'}</strong></span>)}</div></> : null}
        {ping ? <Alert tone={ping.ok ? 'success' : 'warning'}>{ping.ok ? 'Соединение и подпись работают.' : 'Соединение пока не подтверждено.'}<br />Время поставщика (UTC): {ping.server_time}</Alert> : null}
      </div>}
    </div>
    {verification ? <Alert tone={verification.valid ? 'success' : verification.uncertain ? 'warning' : 'info'}>{verification.uncertain ? 'Исходный запрос ещё проверяется. Новый заказ не создавайте.' : verification.valid ? `Ключ доступен: ${cloud0301PlanName(verification.plan)}.` : verification.status === 'used' ? 'Ключ уже использован.' : verification.status === 'expired' ? 'Срок действия ключа истёк.' : verification.status === 'disabled' ? 'Ключ отключён.' : 'Ключ не найден.'}{verification.expires_at ? <><br />Срок действия: {verification.expires_at}</> : null}{verification.client_order_id ? <><br />Номер заказа сайта: <span className="code">{verification.client_order_id}</span></> : null}</Alert> : null}
    {orders ? orders.length ? <div className="cloud0301__results">{orders.map(order => <article key={order.order_id}><Cloud0301OrderDetails order={order} /></article>)}</div> : <p role="status" className="field-hint">Заказ не найден. Если ключ ещё доступен, откройте его в разделе активации.</p> : null}
    {notFound.length ? <Alert tone="info">Не найдены: <span className="code">{notFound.join(', ')}</span></Alert> : null}
  </section>;
}
