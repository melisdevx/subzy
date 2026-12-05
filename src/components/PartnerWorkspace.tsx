import { useEffect, useId, useRef, useState } from 'react';
import { createPartnerRequestKey, partnerActivationStorageKey, partnerApi, PartnerApiError, type PartnerActivation as Order, type PartnerPreflight as Preflight, type PartnerInvoice as Invoice, type PartnerCreateInput as Body, type PartnerStripeFactory } from '../lib/partnerApi';
import { partnerInvoiceLink } from '../lib/partnerContract';
import ChatgptBrowserNotice from './ChatgptBrowserNotice';
import { Alert, Button, Icon } from './ui';
import './Cloud0301.css';

interface Props {
  cardKey: string;
  card: { available: boolean; product?: string; plan?: string };
  onReset: () => void;
  active: boolean;
}

type RequestRecord = { key: string; kind: 'create' | 'retry' | 'recovery'; previousId?: string };
type Saved = { plan?: string; orderId?: string; pending?: RequestRecord };
type Replay = { key: string; body: Body; expires: number };

const retryPlans = new Set(['go', 'plus', 'pro_5x', 'pro_20x', 'pro_50x']);
const statuses: Record<string, string> = {
  processing: 'Активация выполняется',
  completed: 'Активация завершена',
  failed: 'Активация завершилась без списания',
  requires_attention: 'Результат требует сверки',
  requires_verification: 'Требуется подтверждение платежа',
};
const instructions: Record<string, string> = {
  invalid_request: 'Проверьте ключ и вставьте полный JSON с полем sessionToken.',
  payload_too_large: 'Получите и вставьте полный JSON сессии размером до 256 КиБ.',
  recovery_not_required: 'Восстановление больше не требуется. Проверьте аккаунт снова.',
  stripe_action_failed: 'Подтверждение Stripe не завершилось. Проверяем состояние активации.',
  verification_expired: 'Срок проверки Stripe истёк. Проверяем состояние активации.',
  account_ineligible: 'Аккаунт не прошёл проверку для этого тарифа.',
  subscription_already_satisfied: 'У аккаунта уже есть подходящая подписка.',
  session_rejected: 'Получите свежую сессию ChatGPT и проверьте аккаунт снова.',
  code_unavailable: 'Ключ недоступен. Проверьте состояние активации.',
  retry_unavailable: 'Повтор недоступен. Обратитесь в поддержку с номером активации.',
  invoice_unavailable: 'Счёт пока недоступен. Проверьте позже.',
  idempotency_conflict: 'Исходный запрос требует сверки. Передайте его номер в поддержку.',
  not_found: 'Запись пока недоступна. Проверьте состояние позже.',
};
const quoteErrors = new Set([
  'upgrade_confirmation_required', 'upgrade_quote_unavailable', 'upgrade_quote_changed', 'upgrade_quote_expired',
]);

function errorDetails(failure: unknown) {
  return failure instanceof PartnerApiError ? failure : undefined;
}

function formatMinor(amount: number, currency: string, exponent?: number) {
  if (typeof exponent !== 'number' || !Number.isInteger(exponent) || exponent < 0 || exponent > 6) {
    return `${amount} ${currency} (в минимальных единицах валюты)`;
  }
  const digits = String(Math.abs(amount)).padStart(exponent + 1, '0');
  const number = exponent ? `${digits.slice(0, -exponent)},${digits.slice(-exponent)}` : digits;
  return `${amount < 0 ? '−' : ''}${number} ${currency}`;
}

let stripeLoader: Promise<PartnerStripeFactory> | undefined;

function loadStripe(): Promise<PartnerStripeFactory> {
  const browser = window as Window & { Stripe?: PartnerStripeFactory };
  if (browser.Stripe) return Promise.resolve(browser.Stripe);
  if (!stripeLoader) {
    stripeLoader = new Promise<PartnerStripeFactory>((resolve, reject) => {
      const script = document.createElement('script');
      const fail = () => {
        clearTimeout(timeout);
        script.remove();
        reject(new Error('Stripe недоступен.'));
      };
      const timeout = window.setTimeout(fail, 15_000);
      script.src = 'https://js.stripe.com/v3/';
      script.async = true;
      script.onerror = fail;
      script.onload = () => {
        clearTimeout(timeout);
        if (browser.Stripe) resolve(browser.Stripe);
        else fail();
      };
      document.head.append(script);
    }).catch(failure => {
      stripeLoader = undefined;
      throw failure;
    });
  }
  return stripeLoader;
}

export default function PartnerWorkspace(props: Props) {
  return <PartnerActivation key={props.cardKey} {...props} />;
}

function PartnerActivation({ active, card, cardKey, onReset }: Props) {
  const formId = useId();
  const [storageKey, setStorageKey] = useState('');
  const [saved, setSaved] = useState<Saved>({});
  const [order, setOrder] = useState<Order>();
  const [owned, setOwned] = useState(false);
  const [initialized, setInitialized] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [blockedUntil, setBlockedUntil] = useState(0);
  const [now, setNow] = useState(Date.now());
  const [visible, setVisible] = useState(() => document.visibilityState !== 'hidden');
  const [session, setSession] = useState('');
  const [consent, setConsent] = useState(false);
  const [prepared, setPrepared] = useState<Preflight>();
  const [recoveryRequired, setRecoveryRequired] = useState(false);
  const [retryNeedsPreflight, setRetryNeedsPreflight] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [replay, setReplay] = useState<Replay>();
  const [requestMissing, setRequestMissing] = useState(false);
  const [invoice, setInvoice] = useState<Invoice>();
  const [stripeNeedsStatus, setStripeNeedsStatus] = useState(false);
  const [stripeStopped, setStripeStopped] = useState(false);
  const [stripeGranted, setStripeGranted] = useState(false);
  const running = useRef(false);
  const mounted = useRef(false);
  const activeRef = useRef(active);
  const cooldown = useRef(0);
  const pollDelay = useRef(5_000);
  const resumeAt = useRef(0);
  const stripeAttempt = useRef<AbortController | undefined>(undefined);

  const pending = saved.pending;
  const quote = prepared?.quote;
  const quoteEnds = quote?.expires_at ? Date.parse(quote.expires_at) : 0;
  const hasQuote = Boolean(quote?.quote_id && Number.isFinite(quoteEnds) && now < quoteEnds);
  const plan = card.plan ?? saved.plan;
  const retryable = owned && order?.status === 'failed' && retryPlans.has(plan ?? '');
  const canSubmitRetry = retryable && (!retryNeedsPreflight || prepared?.eligible === true);
  const canAct = active && !busy && now >= blockedUntil && Boolean(storageKey);
  const canReplay = replay && replay.key === pending?.key && now < replay.expires;
  const pollable = Boolean(pending && pending.kind !== 'recovery') || (owned && (
    order?.status === 'processing' || order?.status === 'requires_attention' || stripeNeedsStatus
      || (order?.status === 'requires_verification' && stripeGranted)
  ));

  useEffect(() => {
    mounted.current = true;
    const visibility = () => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', visibility);
    return () => {
      mounted.current = false;
      stripeAttempt.current?.abort();
      document.removeEventListener('visibilitychange', visibility);
    };
  }, []);

  useEffect(() => {
    activeRef.current = active;
    if (!active) {
      stripeAttempt.current?.abort();
      setSession('');
      setConsent(false);
      setPrepared(undefined);
      setRecoveryRequired(false);
      setConfirmed(false);
      setReplay(undefined);
      setInvoice(undefined);
    }
  }, [active]);

  useEffect(() => {
    let cancelled = false;
    async function restore() {
      try {
        const key = await partnerActivationStorageKey(cardKey);
        if (cancelled) return;
        const raw = localStorage.getItem(key);
        if (raw) setSaved(JSON.parse(raw) as Saved);
        setStorageKey(key);
      } catch {
        if (!cancelled) setError('Хранилище запросов недоступно. Для работы с активацией откройте сайт в защищённом браузере с доступом к локальному хранилищу.');
      }
    }
    void restore();
    return () => { cancelled = true; };
  }, [cardKey]);

  useEffect(() => {
    if (!blockedUntil && !quoteEnds && !replay) return;
    const tick = () => {
      const time = Date.now();
      setNow(time);
      if (replay && time >= replay.expires) setReplay(undefined);
      if (blockedUntil && time >= blockedUntil) setBlockedUntil(0);
      if (quoteEnds && time >= quoteEnds) setConfirmed(false);
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [blockedUntil, quoteEnds, replay]);

  function remember(next: Saved, required = false) {
    next = { plan, ...next };
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
    } catch (failure) {
      if (required) throw failure;
    }
    if (mounted.current) setSaved(next);
  }

  function wait(ms: number) {
    cooldown.current = Math.max(cooldown.current, Date.now() + ms);
    setBlockedUntil(cooldown.current);
    setNow(Date.now());
  }

  function pauseFor(failure: unknown) {
    const detail = errorDetails(failure);
    if (detail?.retryAfter && detail.retryAfter > 0) wait(detail.retryAfter * 1000);
    else if (detail?.status === 429 || detail?.status === 503) wait(5_000);
  }

  function report(failure: unknown) {
    pauseFor(failure);
    const detail = errorDetails(failure);
    const code = detail?.reason ?? detail?.code ?? '';
    setError(quoteErrors.has(code) ? 'Котировка изменилась или истекла. Проверьте аккаунт и подтвердите новую сумму.'
      : instructions[code] ?? 'Не удалось выполнить запрос. Обновите состояние и повторите проверку позже.');
  }

  async function run(label: string, task: () => Promise<void>, quiet = false) {
    if (!activeRef.current || running.current || Date.now() < cooldown.current || !storageKey) return;
    running.current = true;
    setBusy(label);
    setError('');
    if (!quiet) setNotice('');
    try {
      await task();
    } catch (failure) {
      if (mounted.current) report(failure);
    } finally {
      running.current = false;
      if (mounted.current) setBusy('');
    }
  }

  function accept(result: Order, isOwned: boolean, persist = true) {
    if (persist && isOwned) remember({ orderId: result.id });
    if (!mounted.current) return;
    setOwned(isOwned);
    setOrder(result);
    setRequestMissing(false);
    setReplay(undefined);
    setStripeNeedsStatus(false);
    if (result.id !== order?.id || result.status !== 'requires_verification') setStripeGranted(false);
    if (result.id !== order?.id) {
      setInvoice(undefined);
      setStripeStopped(false);
      pollDelay.current = 5_000;
    }
  }

  async function refresh() {
    if (pending && pending.kind !== 'recovery') {
      let found: Order;
      try {
        setRequestMissing(false);
        found = (await partnerApi.byRequest(pending.key)).data;
      } catch (failure) {
        if (errorDetails(failure)?.status !== 404) throw failure;
        setRequestMissing(true);
        setNotice('Запрос пока не найден. Повторите проверку после паузы.');
        wait(5_000);
        return;
      }
      accept(found, true);
      return;
    }
    if (pending) return;
    const savedId = saved.orderId;
    if (savedId) {
      try {
        accept((await partnerApi.status(savedId)).data, true, false);
        return;
      } catch (failure) {
        if (errorDetails(failure)?.status !== 404) throw failure;
        setOwned(false);
        setOrder(undefined);
        setInvoice(undefined);
      }
    }
    let found: Order;
    try {
      found = (await partnerApi.byCode(cardKey.trim())).data;
    } catch (failure) {
      if (errorDetails(failure)?.status !== 404) throw failure;
      if (savedId) setError(instructions.not_found);
      return;
    }
    if (found.id === savedId) {
      accept(found, false, false);
      return;
    }
    try {
      accept((await partnerApi.status(found.id)).data, true);
    } catch (failure) {
      if (![403, 404].includes(errorDetails(failure)?.status ?? 0)) throw failure;
      accept(found, false, false);
    }
  }

  useEffect(() => {
    if (!canAct || !visible || (initialized && !pollable)) return;
    const delay = Math.max(0, resumeAt.current - Date.now());
    const timer = window.setTimeout(() => {
      void run('status', async () => {
        try {
          await refresh();
          setInitialized(true);
        } finally {
          resumeAt.current = Date.now() + pollDelay.current;
          pollDelay.current = Math.min(pollDelay.current * 2, 60_000);
        }
      }, true);
    }, delay);
    return () => window.clearTimeout(timer);
  });

  function baseBody(value: string): Body {
    return { code: cardKey.trim(), credential: { mode: 'session', session: value }, consent: true, confirmed: true };
  }

  async function preflight(body: Body) {
    setPrepared(undefined);
    setConfirmed(false);
    setRecoveryRequired(false);
    try {
      const { data: result } = await partnerApi.preflight(body);
      if (!activeRef.current || !mounted.current) return;
      if (result.warnings?.some(warning => warning.code === 'GPT_SESSION_INCOMPLETE')) {
        setError('Получите и вставьте полный JSON сессии ChatGPT.');
      } else if (result.eligible === true) setPrepared(result);
      else setError(instructions.account_ineligible);
    } catch (failure) {
      if (!activeRef.current || !mounted.current) return;
      const detail = errorDetails(failure);
      if (detail?.reason === 'subscription_recovery_required') setRecoveryRequired(true);
      else if (detail?.warnings?.includes('GPT_SESSION_INCOMPLETE')) setError('Получите и вставьте полный JSON сессии ChatGPT.');
      else throw failure;
    }
  }

  async function send(record: RequestRecord, body: Body) {
    setRequestMissing(false);
    let recovered = false;
    try {
      if (record.kind === 'recovery') {
        const { data: result, retryAfter } = await partnerApi.recoverSubscription(body, record.key);
        if (result.status !== 'cleared') {
          setNotice('Восстановление ещё проверяется. После паузы повторите исходный запрос.');
          wait(Math.max(5, retryAfter ?? 0) * 1000);
          return;
        }
        recovered = true;
      } else {
        const { data: result } = record.kind === 'retry' && record.previousId
          ? await partnerApi.retry(record.previousId, body, record.key)
          : await partnerApi.create(body, record.key);
        accept(result, true);
      }
    } catch (failure) {
      const detail = errorDetails(failure);
      const code = detail?.code ?? '';
      const uncertain = detail?.uncertain || !detail || (detail.status !== undefined && (
        detail.status >= 500 || [408, 429].includes(detail.status)
      )) || ['idempotency_conflict', 'recovery_in_progress'].includes(code);
      if (uncertain) {
        if (code === 'idempotency_conflict') setReplay(undefined);
        wait(5_000);
        setNotice(record.kind === 'recovery'
          ? 'Результат восстановления уточняется. Повторите исходный запрос после паузы.'
          : 'Ответ на запрос пока не подтверждён. Проверьте его состояние по номеру запроса.');
      } else {
        remember({ orderId: saved.orderId });
        setReplay(undefined);
        if (record.kind === 'retry' && detail?.reason === 'session_rejected') setRetryNeedsPreflight(true);
        if (record.kind === 'create' && code === 'code_unavailable') {
          resumeAt.current = 0;
          setInitialized(false);
        }
        if ((quoteErrors.has(code) || code === 'recovery_not_required' || detail?.reason === 'subscription_recovery_required')
          && activeRef.current && mounted.current) {
          setSession(body.credential.session as string);
          setConsent(true);
          if (detail?.reason === 'subscription_recovery_required') setRecoveryRequired(true);
        }
      }
      throw failure;
    }
    if (recovered) {
      remember({ orderId: saved.orderId });
      setReplay(undefined);
      if (activeRef.current && mounted.current) {
        setSession(body.credential.session as string);
        setConsent(true);
        setNotice('Подписка восстановлена. Проверяем аккаунт перед активацией.');
        await preflight(body);
      }
    }
  }

  function submit(kind: RequestRecord['kind']) {
    if (!canAct || !confirmed || !consent || pending || !initialized) return;
    if (kind === 'create' && (saved.orderId || prepared?.eligible !== true || (prepared.upgrade_confirmation_required
      && (!hasQuote || Date.now() >= quoteEnds)))) return;
    if (kind === 'retry' && (!retryable || !order || (retryNeedsPreflight && !prepared?.eligible))) return;
    if (kind === 'recovery' && !recoveryRequired) return;

    const body = baseBody(session);
    if (kind === 'create' && prepared?.upgrade_confirmation_required) body.quote_id = quote?.quote_id;

    void run(kind, async () => {
      const stored = localStorage.getItem(storageKey);
      const latest = stored ? JSON.parse(stored) as Saved : {};
      if (latest.orderId !== saved.orderId || latest.pending?.key !== saved.pending?.key) {
        setSaved(latest);
        setInitialized(false);
        resumeAt.current = 0;
        return;
      }
      const record: RequestRecord = { key: createPartnerRequestKey(), kind, ...(kind === 'retry' && order ? { previousId: order.id } : {}) };
      remember({ orderId: saved.orderId, pending: record }, true);
      setReplay({ key: record.key, body, expires: Date.now() + 5 * 60_000 });
      setSession('');
      setConsent(false);
      setPrepared(undefined);
      setConfirmed(false);
      setRecoveryRequired(false);
      await send(record, body);
    });
  }

  function verifyPayment(id: string) {
    void run('stripe', async () => {
      const controller = new AbortController();
      stripeAttempt.current = controller;
      try {
        const Stripe = await loadStripe();
        controller.signal.throwIfAborted();
        const { data: completed } = await partnerApi.verifyStripe(id, { Stripe, signal: controller.signal });
        setStripeGranted(completed.granted);
        if (completed.exhausted || completed.expired || completed.attempts_left === 0) setStripeStopped(true);
        setNotice(completed.granted ? 'Stripe подтвердил проверку. Проверяем итог активации.'
          : 'Платёж пока не подтверждён. Проверяем состояние активации.');
      } catch (failure) {
        if (errorDetails(failure)?.status === 410) setStripeStopped(true);
        if (!controller.signal.aborted) throw failure;
      } finally {
        stripeAttempt.current = undefined;
        if (mounted.current) {
          setStripeNeedsStatus(true);
          pollDelay.current = 5_000;
          resumeAt.current = Date.now() + 5_000;
        }
      }
    });
  }

  const showForm = initialized && !pending && (retryable || (!saved.orderId && !order && card.available));
  const invoiceUrl = invoice && partnerInvoiceLink(invoice.invoice_url);
  const seconds = Math.max(0, Math.ceil((blockedUntil - now) / 1000));

  return <section className="card-panel cloud0301 cloud0301__workspace" aria-busy={Boolean(busy) || undefined}>
    <div className="cloud0301__tools-heading">
      <span className="field-hint">АКТИВАЦИЯ CHATGPT</span>
      <Button variant="ghost" onClick={onReset} disabled={Boolean(busy)}><Icon name="back" /> Другой ключ</Button>
    </div>
    <h2>{order ? 'Состояние подписки' : 'Активация подписки'}</h2>
    {plan && <p className="muted">{plan}</p>}
    {error && <Alert tone="error">{error}</Alert>}
    {notice && <Alert tone="info">{notice}</Alert>}
    {seconds > 0 && <p className="field-hint">Следующий запрос доступен через {seconds} сек.</p>}
    {busy === 'status' && <p className="field-hint" role="status">Проверяем состояние активации…</p>}
    {order && <>
      <Alert tone={order.status === 'completed' ? 'success' : order.status === 'failed' || order.status === 'requires_attention' ? 'warning' : 'info'}>
        {order.status === 'completed' && (plan === 'pro_5x_renew' || plan === 'pro_20x_renew')
          ? 'Карта для продления привязана. Следующий счёт оплачивается отдельно.'
          : statuses[order.status] ?? 'Состояние уточняется'}
      </Alert>
      <dl className="summary-list"><div><dt>Номер активации</dt><dd className="code">{order.id}</dd></div></dl>
      {order.status === 'requires_attention' && <p className="field-hint">Если статус сохраняется, передайте номер активации в поддержку.</p>}
      {!owned && <p className="field-hint">Управление активацией доступно в браузере, где она была создана.</p>}
      {owned && !pending && order.status === 'requires_verification' && <>
        {stripeStopped && <Alert tone="warning">Проверка Stripe недоступна. Передайте номер активации в поддержку.</Alert>}
        {!stripeStopped && !stripeGranted && <Button onClick={() => verifyPayment(order.id)} loading={busy === 'stripe'} disabled={!canAct || stripeNeedsStatus}>
          Подтвердить платёж в Stripe
        </Button>}
      </>}
      {owned && !pending && order.status === 'completed' && <>
        <Button variant="secondary" loading={busy === 'invoice'} disabled={!canAct} onClick={() => void run('invoice', async () => {
          setInvoice(undefined);
          const { data: result } = await partnerApi.invoice(order.id);
          if (activeRef.current && mounted.current) setInvoice(result);
        })}>Получить счёт</Button>
        {invoiceUrl && <a href={invoiceUrl} target="_blank" rel="noopener noreferrer">Открыть счёт <Icon name="external" /></a>}
        {invoice && !invoiceUrl && <Alert tone="warning">Ссылка на счёт недоступна.</Alert>}
        {invoice && typeof invoice.final_amount_minor === 'number' && invoice.currency && <p>
          Итоговая сумма — {formatMinor(invoice.final_amount_minor, invoice.currency, invoice.currency === 'USD' ? 2 : undefined)}
        </p>}
      </>}
    </>}
    {pending && <Alert tone="warning">
      {pending.kind === 'recovery' ? 'Результат восстановления подписки уточняется.' : 'Проверяем результат исходного запроса.'}
      <p className="field-hint">Номер запроса <span className="code">{pending.key}</span></p>
      {!canReplay && <p>Если результат не появится, передайте номер запроса в поддержку.</p>}
    </Alert>}
    {pending && canReplay && (pending.kind === 'recovery' || requestMissing) && <Button variant="secondary" disabled={!canAct}
      onClick={() => { if (Date.now() < replay.expires) void run(pending.kind, () => send(pending, replay.body)); }}>
      Повторить исходный запрос
    </Button>}
    {pending?.kind !== 'recovery' && <Button variant="secondary" disabled={!canAct} onClick={() => void run('status', async () => {
      await refresh();
      setInitialized(true);
    })}><Icon name="refresh" /> Обновить состояние</Button>}
    {initialized && !pending && !order && !card.available && <Alert tone="warning">Ключ недоступен для активации.</Alert>}
    {showForm && <form className="stack" onSubmit={event => {
      event.preventDefault();
      if (canSubmitRetry || recoveryRequired || prepared) {
        submit(canSubmitRetry ? 'retry' : recoveryRequired ? 'recovery' : 'create');
        return;
      }
      if (!canAct || !consent) return;
      void run('preflight', () => preflight(baseBody(session)));
    }}>
      <ChatgptBrowserNotice />
      <p id={formId + '-instructions'}>Откройте <a href="https://chatgpt.com/api/auth/session" target="_blank" rel="noopener noreferrer">страницу сессии ChatGPT</a> в нужном аккаунте и скопируйте JSON целиком.</p>
      <label htmlFor={formId}>JSON сессии ChatGPT</label>
      <textarea id={formId} aria-describedby={formId + '-instructions'} className="textarea" rows={5} autoComplete="off" spellCheck={false} maxLength={262_144}
        disabled={!canAct} value={session} onChange={event => {
          setSession(event.target.value);
          setPrepared(undefined);
          setConfirmed(false);
          setRecoveryRequired(false);
        }} />
      <label className="cloud0301__checkbox">
        <input type="checkbox" checked={consent} disabled={!canAct} onChange={event => {
          setConsent(event.target.checked);
          if (!event.target.checked) {
            setPrepared(undefined);
            setConfirmed(false);
            setRecoveryRequired(false);
          }
        }} />
        <span>Согласен на обработку и передачу сессии сервису активации.</span>
      </label>
      {prepared?.account?.current_plan && <p className="field-hint">Текущий тариф — {prepared.account.current_plan}</p>}
      {quote && <dl className="summary-list">
        <div><dt>Оценка суммы за повышение тарифа</dt><dd>{formatMinor(quote.amount_minor, quote.currency, quote.minor_unit_exponent)}</dd></div>
        {quote.country && <div><dt>Регион</dt><dd>{quote.country}</dd></div>}
        {Number.isFinite(quoteEnds) && quoteEnds > 0 && <div><dt>Действует до</dt><dd>{new Date(quoteEnds).toLocaleString('ru')}</dd></div>}
      </dl>}
      {prepared?.upgrade_confirmation_required && !hasQuote && <Alert tone="warning">
        {quoteEnds && quoteEnds <= now ? 'Срок котировки истёк. Проверьте аккаунт снова.' : 'Котировка пока недоступна. Проверьте аккаунт позже.'}
      </Alert>}
      {recoveryRequired && <Alert tone="warning">Восстановление изменит состояние действующей подписки. После него аккаунт будет проверен повторно.</Alert>}
      {(canSubmitRetry || recoveryRequired || (prepared && (!prepared.upgrade_confirmation_required || hasQuote))) &&
        <label className="cloud0301__checkbox">
          <input type="checkbox" checked={confirmed} disabled={!canAct} onChange={event => setConfirmed(event.target.checked)} />
          <span>{canSubmitRetry ? 'Подтверждаю повтор для того же аккаунта.' : recoveryRequired ? 'Подтверждаю восстановление подписки.'
            : prepared?.upgrade_confirmation_required ? 'Подтверждаю активацию и указанную сумму повышения тарифа.' : 'Подтверждаю активацию на выбранном аккаунте.'}</span>
        </label>}
      <div className="form-actions">
        <Button type="submit" loading={Boolean(busy) && busy !== 'status'}
          disabled={!canAct || !session.trim() || !consent
            || Boolean((canSubmitRetry || recoveryRequired || prepared) && (!confirmed || (prepared?.upgrade_confirmation_required && !hasQuote)))}>
          {canSubmitRetry ? 'Повторить активацию' : recoveryRequired ? 'Восстановить подписку' : prepared ? 'Активировать подписку' : 'Подтвердить ключ и проверить аккаунт'}
        </Button>
        {prepared && <Button type="button" variant="secondary" disabled={!canAct}
          onClick={() => void run('preflight', () => preflight(baseBody(session)))}>
          Проверить аккаунт снова
        </Button>}
      </div>
    </form>}
  </section>;
}
