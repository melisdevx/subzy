import { useEffect, useRef, useState } from 'react';
import { exchangeApi, ExchangeApiError } from '../lib/exchangeApi';
import type { ExchangeChallenge as Challenge } from '../lib/exchangeTypes';
import { Alert, Button, Icon } from './ui';
import './ExchangeTools.css';

interface Props { challenge: Challenge; cdkCode: string; taskId: string; onResolved: () => void; }
interface StripeIntent { status?: string; }
interface StripeResult { paymentIntent?: StripeIntent; error?: { message?: string }; }
interface StripeInstance {
  retrievePaymentIntent(secret: string): Promise<StripeResult>;
  handleNextAction(options: { clientSecret: string }): Promise<StripeResult>;
}
type StripeFactory = (key: string, options?: { locale: string }) => StripeInstance;
type StripeWindow = Window & { Stripe?: StripeFactory };
let stripeLoader: Promise<StripeFactory> | null = null;
const instances = new Map<string, StripeInstance>();
const pending = new Set<string>();
// Task identity contains no credentials; a new challenge must not bypass its rate limit.
const retryDeadlines = new Map<string, number>();

function loadStripe(): Promise<StripeFactory> {
  const factory = (window as StripeWindow).Stripe;
  if (factory) return Promise.resolve(factory);
  if (stripeLoader) return stripeLoader;
  stripeLoader = new Promise<StripeFactory>((resolve, reject) => {
    let script = document.querySelector<HTMLScriptElement>('script[src="https://js.stripe.com/v3/"]');
    const created = !script;
    if (!script) { script = document.createElement('script'); script.src = 'https://js.stripe.com/v3/'; script.async = true; }
    const target = script;
    const finish = (error?: Error) => {
      window.clearTimeout(timer);
      target.removeEventListener('load', loaded); target.removeEventListener('error', failed);
      const current = (window as StripeWindow).Stripe;
      if (error || !current) { if (created) target.remove(); reject(error ?? new Error('Не удалось загрузить проверку Stripe.')); }
      else resolve(current);
    };
    const loaded = () => finish();
    const failed = () => finish(new Error('Не удалось загрузить Stripe. Проверьте соединение и повторите попытку.'));
    const timer = window.setTimeout(failed, 20_000);
    target.addEventListener('load', loaded, { once: true }); target.addEventListener('error', failed, { once: true });
    if (created) document.head.append(target);
  }).catch(error => { stripeLoader = null; throw error; });
  return stripeLoader;
}

export default function ExchangeChallenge({ challenge, cdkCode, taskId, onResolved }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [resolved, setResolved] = useState(false);
  const [retryAt, setRetryAt] = useState(0);
  const [now, setNow] = useState(Date.now());
  const generation = useRef(0);
  const mounted = useRef(false);
  const current = useRef({ challenge, cdkCode, taskId, onResolved });
  current.current = { challenge, cdkCode, taskId, onResolved };
  const operationKey = `${taskId}:${cdkCode.trim().toUpperCase()}`;

  useEffect(() => {
    mounted.current = true;
    const deadline = retryDeadlines.get(operationKey) || 0;
    if (deadline <= Date.now()) retryDeadlines.delete(operationKey);
    generation.current += 1; setError(''); setResolved(false); setRetryAt(deadline > Date.now() ? deadline : 0); setNow(Date.now()); setBusy(false);
    return () => { mounted.current = false; generation.current += 1; };
  }, [challenge.type, challenge.client_secret, challenge.publishable_key, cdkCode, taskId]);
  useEffect(() => {
    if (!retryAt) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [retryAt]);

  async function verify() {
    if (busy || Date.now() < Math.max(retryAt, retryDeadlines.get(operationKey) || 0)) return;
    if (pending.has(operationKey)) { setError('Предыдущая проверка этой задачи ещё выполняется. Дождитесь её завершения.'); return; }
    const request = current.current;
    if (request.challenge.type !== 'stripe') return;
    const requestGeneration = generation.current;
    pending.add(operationKey); setBusy(true); setError(''); setResolved(false);
    const isSameTask = () => current.current.taskId === request.taskId && current.current.cdkCode === request.cdkCode;
    const isCurrent = () => mounted.current && generation.current === requestGeneration && isSameTask()
      && current.current.challenge.type === request.challenge.type
      && current.current.challenge.publishable_key === request.challenge.publishable_key
      && current.current.challenge.client_secret === request.challenge.client_secret;
    try {
      const factory = await loadStripe();
      if (!isCurrent()) return;
      let stripe = instances.get(request.challenge.publishable_key);
      if (!stripe) { stripe = factory(request.challenge.publishable_key, { locale: 'ru' }); instances.set(request.challenge.publishable_key, stripe); }
      let retrieved = await stripe.retrievePaymentIntent(request.challenge.client_secret);
      if (!isCurrent()) return;
      if (retrieved.error) throw new Error(retrieved.error.message || 'Не удалось проверить состояние Stripe.');
      let intent = retrieved.paymentIntent;
      let actionError: StripeResult['error'];
      if (intent?.status === 'requires_action') {
        const handled = await stripe.handleNextAction({ clientSecret: request.challenge.client_secret });
        if (!isCurrent()) return;
        // Even an action error can accompany a completed verification round. Retrieve its actual state.
        actionError = handled.error;
        retrieved = await stripe.retrievePaymentIntent(request.challenge.client_secret);
        if (!isCurrent()) return;
        if (retrieved.error) throw new Error(retrieved.error.message || 'Не удалось подтвердить результат проверки.');
        intent = retrieved.paymentIntent;
      }
      if (!intent?.status || intent.status === 'requires_action') {
        setError(actionError ? 'Проверка Stripe не завершена. Её можно пройти ещё раз, пока задача ожидает подтверждения.'
          : 'Проверка ещё не завершена. Нажмите кнопку и пройдите её снова, пока задача ожидает подтверждения.');
        return;
      }
      // API §7.4 resumes the task once the intent leaves requires_action, even if payment has failed.
      const response = await exchangeApi.challengeResolved(request.cdkCode, request.taskId);
      if (!isCurrent()) return;
      if (response.status !== 'resolved') throw new Error('Поставщик не подтвердил завершение проверки. Обновите статус задачи.');
      setResolved(true); request.onResolved();
    } catch (cause) {
      if (cause instanceof ExchangeApiError && typeof cause.retryAfter === 'number' && cause.retryAfter > 0) {
        const deadline = Date.now() + cause.retryAfter * 1000;
        retryDeadlines.set(operationKey, Math.max(deadline, retryDeadlines.get(operationKey) || 0));
        // The limit belongs to the task, including a challenge replaced while this response was pending.
        if (mounted.current && isSameTask()) { setRetryAt(retryDeadlines.get(operationKey) || 0); setNow(Date.now()); }
      }
      if (!isCurrent()) return;
      setError(cause instanceof Error ? cause.message : 'Не удалось завершить проверку. Повторите попытку.');
      if (cause instanceof ExchangeApiError) {
        if (cause.status === 409 || cause.uncertain) request.onResolved();
      }
    } finally {
      pending.delete(operationKey);
      if (isCurrent()) setBusy(false);
    }
  }

  const retryRemaining = Math.max(0, Math.ceil((retryAt - now) / 1000));
  return <section className="exchange-challenge" aria-label="Проверка пользователя для активации" aria-busy={busy || undefined}>
    <Alert tone={resolved ? 'success' : 'warning'}>{resolved ? 'Проверка передана поставщику. Ожидайте обновления статуса задачи.' : 'Для продолжения нужна проверка пользователя. Пройдите её лично в своём браузере и оставьте страницу открытой.'}</Alert>
    {challenge.type === 'stripe' ? <>
      <p className="field-hint">Проверка откроется в официальном окне Stripe. Обычно на её прохождение отводится около 5 минут.</p>
      {error ? <Alert tone="error">{error}</Alert> : null}
      {retryRemaining > 0 ? <p className="field-hint" role="status">Следующая попытка доступна через {retryRemaining} сек.</p> : null}
      {resolved ? <Button type="button" variant="secondary" onClick={() => setResolved(false)}>Поставщик снова просит проверку</Button> : <Button type="button" loading={busy} disabled={retryRemaining > 0} onClick={() => void verify()}><Icon name="lock" /> Пройти проверку пользователя</Button>}
    </> : <p className="field-hint">Этот способ проверки пока не поддерживается. Обратитесь к продавцу и сохраните номер задачи.</p>}
  </section>;
}
