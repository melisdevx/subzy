import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { canActivate, redeemStatus } from '../lib/providerTypes';
import { lookupMessage } from '../lib/messages';
import type { RedeemActivationInput, RedeemCard, RedeemServiceLevel } from '../lib/providerTypes';
import { Icon } from './ui';
import ChatgptBrowserNotice from './ChatgptBrowserNotice';
import './ProviderActivation.css';

interface Props {
  card: RedeemCard;
  cardKey: string;
  busy: boolean;
  error?: string;
  serviceLevel?: RedeemServiceLevel;
  blocked?: boolean;
  cooldownRemaining?: number | null;
  refreshContent?: ReactNode;
  onActivate: (input: RedeemActivationInput) => Promise<void> | void;
  onRefresh: () => void;
  onReset: () => void;
}

type Channel = 'session' | 'uid';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const STATUS_LABELS: Record<string, string> = {
  'activation.ready': 'Готов к активации',
  'activation.processing': 'Активация выполняется',
  'activation.completed': 'Подписка активирована',
  'activation.verify_failed': 'Зачислено, нужна проверка подписки',
  'activation.cooldown': 'Активация временно приостановлена',
  'stock.out_of_stock': 'Тариф временно недоступен',
  'provider.temporary_error': 'Сервис временно недоступен',
  'provider.uncredited': 'Обратитесь в поддержку',
  'cdk.not_found': 'Ключ не найден',
  'cdk.voided': 'Ключ аннулирован',
  'cdk.abnormal': 'Ошибка ключа',
  'cdk.after_sale_processed': 'По ключу уже обработано обращение',
  'cdk.exchanged': 'Ключ обменян — используйте новый',
};

function accountUid(value: string, grok: boolean): string {
  let uid = value.trim();
  if (grok && uid.startsWith('{')) {
    try {
      const session: unknown = JSON.parse(uid);
      if (session && typeof session === 'object' && 'session' in session) {
        const detail = session.session;
        if (detail && typeof detail === 'object' && 'userId' in detail && typeof detail.userId === 'string') uid = detail.userId.trim();
      }
    } catch { throw new Error('Вставьте полный JSON со страницы Grok или сам userId.'); }
  }
  if (!UUID.test(uid)) throw new Error(grok ? 'Введите полный Grok userId в формате UUID или JSON с session.userId.' : 'Введите полный UUID аккаунта ChatGPT из поля account.id.');
  return uid;
}

function accountLabel(session: string): string {
  try {
    const data = JSON.parse(session) as { user?: { email?: unknown }; account?: { id?: unknown } };
    if (typeof data.user?.email === 'string') return data.user.email;
    if (typeof data.account?.id === 'string') return data.account.id;
  } catch { /* The complete Session is validated before the confirmation opens. */ }
  return 'Аккаунт из вашей Session';
}

function Notice({ tone, children }: { tone: 'success' | 'warning' | 'error' | 'info'; children: ReactNode }) {
  return <div className={`provider-notice provider-notice--${tone}`} role={tone === 'error' ? 'alert' : 'status'}>{tone === 'success' ? <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="11" fill="currentColor" /><path d="m6.5 12 3.5 3.5 7.5-7.5" fill="none" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg> : <Icon name={tone === 'warning' ? 'warning' : 'info'} size={15} />}<div>{children}</div></div>;
}

function Guide({ grok, channel }: { grok: boolean; channel: Channel }) {
  const uid = channel === 'uid';
  const steps = grok ? [
    { title: 'Проверьте ключ', text: 'Убедитесь, что ключ не использован и соответствует нужному тарифу.' },
    { title: 'Войдите в Grok', text: 'Откройте Grok и войдите в аккаунт, на который хотите зачислить подписку.', href: 'https://grok.com/', link: 'Открыть Grok' },
    { title: 'Откройте страницу Session', text: 'После входа откройте ссылку ниже. В JSON поле session.userId содержит ваш UID.', href: 'https://grok.com/api/auth/session', link: 'Открыть страницу Session' },
    { title: 'Скопируйте userId и активируйте', text: 'Вставьте userId или весь JSON: UID определится автоматически. Проверьте аккаунт и подтвердите активацию.' },
  ] : [
    { title: 'Проверьте ключ', text: 'Убедитесь, что ключ не использован и соответствует нужному тарифу.' },
    { title: uid ? 'Проверьте аккаунт ChatGPT' : 'Войдите в ChatGPT', text: uid ? 'Войдите в нужный аккаунт. Проверьте его текущий тариф и дату окончания подписки.' : 'Войдите в нужный личный аккаунт ChatGPT и убедитесь, что он доступен.', href: 'https://chatgpt.com/', link: 'Открыть ChatGPT' },
    { title: 'Получите AuthSession', text: uid ? 'Откройте страницу AuthSession. Найдите id внутри account и скопируйте только его полное значение.' : 'Откройте AuthSession, скопируйте весь JSON и вставьте его в поле.', href: 'https://chatgpt.com/api/auth/session', link: 'Открыть AuthSession' },
    { title: uid ? 'Проверьте UID и ограничения' : 'Подтвердите активацию', text: uid ? 'Прочитайте ограничения. Проверьте тариф и полный UID в окне подтверждения, затем отправьте заявку.' : 'После отправки дождитесь результата. Статус активации обновится автоматически.' },
  ];
  return <aside className="provider-guide" aria-label="Инструкция по активации">
    <div className="provider-guide__header"><h3>{!grok && uid ? 'Инструкция для UID' : 'Инструкция'}</h3><p>{grok ? 'Активируйте подписку за 4 шага: проверьте ключ и укажите Grok UID.' : uid ? 'Проверьте аккаунт, тариф и полный UID перед активацией.' : 'Четыре простых шага: проверьте ключ и отправьте данные аккаунта.'}</p></div>
    <ol className="provider-guide__steps">{steps.map((step, index) => <li className="provider-guide__step" key={step.title}>
      <span className="provider-guide__number" aria-hidden="true">{String(index + 1).padStart(2, '0')}</span><div><h4>{step.title}</h4><p>{step.text}</p>{step.href ? <a className="provider-guide__link" href={step.href} target="_blank" rel="noopener noreferrer">{step.link}</a> : null}</div>
    </li>)}</ol>
  </aside>;
}

function UidWarning() {
  return <div className="provider-uid-warning"><h3>Перед активацией по UID</h3><ol>
    <li>Используйте UID личного аккаунта. Подписка может не зачислиться на рабочее пространство.</li>
    <li>Нельзя заранее проверить, существует ли аккаунт, принадлежит ли он вам и не заблокирован ли он. Убедитесь, что можете войти в него.</li>
    <li>Нельзя заранее проверить текущий тариф и срок подписки. Убедитесь, что новый тариф подходит для продления или повышения.</li>
    <li>Ошибка в UID может зачислить подписку другому человеку. После отправки её нельзя отменить или перенести. Если сомневаетесь, используйте Session.</li>
  </ol></div>;
}

export default function ProviderActivation({ card, cardKey, busy, error, serviceLevel, blocked = false, cooldownRemaining, refreshContent, onActivate, onRefresh, onReset }: Props) {
  const id = useId();
  const grok = card.app === 'grok';
  const [channel, setChannel] = useState<Channel>('session');
  const [session, setSession] = useState('');
  const [uid, setUid] = useState('');
  const [force, setForce] = useState(false);
  const [localError, setLocalError] = useState('');
  const [sending, setSending] = useState(false);
  const submitting = useRef(false);
  const [confirmation, setConfirmation] = useState<{ input: RedeemActivationInput; account: string } | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const actualChannel: Channel = grok ? 'uid' : channel;
  const status = redeemStatus(card);
  const statusLabel = lookupMessage(STATUS_LABELS, status) ?? 'Проверьте состояние ключа';
  const available = canActivate(card) && !blocked;
  const loading = busy || sending;
  const completed = status === 'activation.completed';
  const processing = status === 'activation.processing';
  const statusTone = completed || available ? 'success' : processing || status === 'activation.cooldown' || status === 'activation.verify_failed' ? 'warning' : 'error';

  useEffect(() => {
    setSession(''); setUid(''); setForce(false); setChannel('session'); setConfirmation(null); setAcknowledged(false); setLocalError('');
  }, [cardKey]);

  useEffect(() => {
    if (confirmation && dialog.current && !dialog.current.open) dialog.current.showModal();
    if (!confirmation && dialog.current?.open) dialog.current.close();
  }, [confirmation]);

  useEffect(() => { if (!available) setConfirmation(null); }, [available]);

  function changeChannel(next: Channel) {
    setChannel(next); setSession(''); setUid(''); setForce(false); setLocalError('');
  }

  function prepareActivation(event: FormEvent) {
    event.preventDefault();
    if (!available || loading || submitting.current) return;
    setLocalError('');
    try {
      let input: RedeemActivationInput;
      let account: string;
      if (actualChannel === 'session') {
        const content = session.trim();
        if (!content) throw new Error('Вставьте весь JSON со страницы AuthSession.');
        let parsed: unknown;
        try { parsed = JSON.parse(content); } catch { throw new Error('Session должна содержать весь JSON со страницы AuthSession.'); }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Вставьте полный JSON объекта Session, а не отдельный токен или UID.');
        input = force ? { session_info: content, force: 1 } : { session_info: content };
        account = accountLabel(content);
      } else {
        const normalized = accountUid(uid, grok);
        setUid(normalized);
        input = { uid: normalized };
        account = normalized;
      }
      setAcknowledged(false);
      setConfirmation({ input, account });
    } catch (err) { setLocalError(err instanceof Error ? err.message : 'Проверьте данные аккаунта.'); }
  }

  async function activate() {
    if (!confirmation || !available || loading || submitting.current) return;
    if ((actualChannel === 'uid' || force) && !acknowledged) return;
    submitting.current = true;
    setSending(true);
    const input = confirmation.input;
    setConfirmation(null);
    setSession(''); setUid(''); setForce(false); setAcknowledged(false);
    try { await onActivate(input); }
    catch (err) { setLocalError(err instanceof Error ? err.message : 'Не удалось отправить активацию. Проверьте статус ключа.'); }
    finally { submitting.current = false; setSending(false); }
  }

  const serviceText = serviceLevel === 'normal' ? 'Сервис работает нормально — можно активировать подписку.' : serviceLevel === 'unstable' ? 'Сервис работает нестабильно. Активация доступна, но возможны задержки и ошибки.' : 'У сервиса наблюдаются сбои. Рекомендуем попробовать позже.';
  const remaining = cooldownRemaining === undefined ? card.cooldown_remaining : cooldownRemaining;

  return <div className={`provider-activation${grok ? ' provider-activation--grok' : ''}`} aria-busy={loading || undefined}>
    {serviceLevel && serviceLevel !== 'unknown' ? <div className={`provider-service provider-service--${serviceLevel}`} role="status"><span className="provider-service__dot" aria-hidden="true" />{serviceText}</div> : null}
    <Notice tone={blocked ? 'warning' : statusTone}>{blocked ? 'Предыдущая отправка ещё не подтверждена. Проверьте состояние ключа перед повторной попыткой.' : statusLabel}{status === 'activation.cooldown' ? <span className="provider-cooldown">{remaining && remaining > 0 ? `Повторная проверка через ${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')}.` : cooldownRemaining === 0 ? 'Время ожидания закончилось. Проверяем доступность ключа.' : 'Дождитесь новой проверки ключа. Продолжительность паузы пока неизвестна.'}</span> : null}</Notice>
    {!grok ? <ChatgptBrowserNotice variant="provider" /> : null}
    <div className="provider-activation__columns">
      <Guide grok={grok} channel={actualChannel} />
      <div className="provider-form-panel">
        <section className="provider-card"><div className="provider-card__body">
          <div className="provider-card__head"><div><h2>{grok ? 'Шаг 2: укажите Grok UID' : actualChannel === 'uid' ? 'Шаг 2: укажите ChatGPT UID' : 'Шаг 2: отправьте Session'}</h2><p className="provider-muted">Статус: <span className={`provider-status-chip${available || completed ? ' provider-status-chip--ok' : ' provider-status-chip--warn'}`}>{statusLabel}</span></p></div><button type="button" className="provider-text-button" onClick={onReset} disabled={loading}>Другой ключ</button></div>
          <div className="provider-gift"><div className="provider-gift__title">{card.gift_name}</div><div className="provider-gift__status">{statusLabel}</div></div>
          <label className="provider-field" htmlFor={`${id}-key`}><span>Ключ активации</span><input id={`${id}-key`} className="provider-input provider-input--big provider-input--center" value={cardKey} disabled /></label>
          <label className="provider-field" htmlFor={`${id}-gift`}><span>Тариф</span><input id={`${id}-gift`} className="provider-input provider-input--big provider-input--center" value={card.gift_name} disabled /></label>
          {localError || error ? <Notice tone="error">{localError || error}</Notice> : null}
          {available ? <form onSubmit={prepareActivation} noValidate>
            {!grok ? <fieldset className="provider-channel"><legend>Способ активации</legend><div className="provider-channel__options">
              <label className={`provider-channel__option${channel === 'session' ? ' provider-channel__option--selected' : ''}`}><input type="radio" name={`${id}-channel`} checked={channel === 'session'} onChange={() => changeChannel('session')} disabled={loading} /><span>Через Session</span><span className="provider-channel__badge">Рекомендуем</span></label>
              <label className={`provider-channel__option${channel === 'uid' ? ' provider-channel__option--selected' : ''}`}><input type="radio" name={`${id}-channel`} checked={channel === 'uid'} onChange={() => changeChannel('uid')} disabled={loading} /><span>Через UID</span></label>
            </div></fieldset> : null}
            {actualChannel === 'session' ? <>
              <label className="provider-field" htmlFor={`${id}-session`}><span className="provider-field__label"><span className="provider-required">*</span> Данные Session <a className="provider-field__help" href="https://chatgpt.com/api/auth/session" target="_blank" rel="noopener noreferrer">Как получить</a></span><textarea id={`${id}-session`} className="provider-textarea" value={session} onChange={event => { setSession(event.target.value); setLocalError(''); }} placeholder="Вставьте весь JSON со страницы AuthSession" autoComplete="off" autoCapitalize="off" spellCheck={false} disabled={loading} required /></label>
              <label className="provider-checkbox provider-checkbox--force"><input type="checkbox" checked={force} onChange={event => setForce(event.target.checked)} disabled={loading} /><span>Принудительная активация с потерей оставшегося срока (необязательно)</span></label>
            </> : <>
              <label className="provider-field" htmlFor={`${id}-uid`}><span><span className="provider-required">*</span> {grok ? 'Grok UID' : 'UID аккаунта ChatGPT'}</span><input id={`${id}-uid`} className="provider-input provider-input--big" value={uid} onChange={event => { setUid(event.target.value); setLocalError(''); }} placeholder={grok ? 'Вставьте userId или полный JSON Session' : 'Полный UUID из поля account.id'} autoComplete="off" autoCapitalize="off" spellCheck={false} disabled={loading} required /></label>
              {!grok ? <><UidWarning /><p className="provider-field-hint">Для проверки подписки всё равно нужна Session или Token. UID их не заменяет.</p></> : null}
            </>}
            <button type="submit" className="provider-button" disabled={loading}>{loading ? <span className="provider-spinner" aria-hidden="true" /> : <Icon name="arrow" size={14} />}Активировать подписку</button>
          </form> : <>
            {status === 'activation.verify_failed' ? <Notice tone="warning">Зачисление выполнено, но наличие подписки не удалось подтвердить. Войдите в аккаунт заново. Если тариф не появился, проверьте подписку ниже.</Notice> : null}
            {processing ? <p className="provider-field-hint">Заявка принята. Дождитесь результата проверки этого ключа. Повторная отправка не требуется.</p> : null}
            {card.account || completed ? <div className="provider-result"><h3>Результат активации</h3><dl><div><dt>Аккаунт</dt><dd>{card.account || 'Не указан'}</dd></div><div><dt>Тариф</dt><dd>{card.gift_name}</dd></div>{completed && card.completed_at ? <div><dt>Завершено</dt><dd>{Number.isNaN(Date.parse(card.completed_at)) ? card.completed_at : new Date(card.completed_at).toLocaleString('ru-RU')}</dd></div> : null}</dl></div> : null}
            <button type="button" className="provider-button provider-button--secondary" onClick={onRefresh} disabled={loading}>{loading ? <span className="provider-spinner" aria-hidden="true" /> : <Icon name="refresh" size={14} />}Проверить состояние ключа</button>
          </>}
        </div></section>
      </div>
    </div>
    {refreshContent}
    <dialog ref={dialog} className="provider-confirm-dialog" aria-labelledby={`${id}-confirm-title`} onCancel={() => setConfirmation(null)} onClose={() => setConfirmation(null)}>
      {confirmation ? <><div className="provider-confirm-dialog__head"><h2 id={`${id}-confirm-title`}>Подтвердите активацию</h2><button type="button" className="provider-dialog-close" aria-label="Закрыть" onClick={() => setConfirmation(null)}><Icon name="close" size={20} /></button></div>
        <dl className="provider-confirm-details"><div><dt>Тариф</dt><dd>{card.gift_name}</dd></div><div><dt>Ключ</dt><dd>{cardKey}</dd></div><div><dt>{actualChannel === 'uid' ? 'Полный UID аккаунта' : 'Аккаунт из Session'}</dt><dd>{confirmation.account}</dd></div></dl>
        {actualChannel === 'uid' ? <Notice tone="warning">Проверьте полный UID и выбранный тариф. После отправки подписку нельзя отменить или перенести на другой аккаунт.{!grok ? ' Состояние и принадлежность аккаунта заранее не проверяются.' : ''}</Notice> : null}
        {force ? <Notice tone="warning">Вы выбрали принудительную активацию. Проверка текущего тарифа будет пропущена. Оставшийся срок подписки может быть утрачен.</Notice> : null}
        {actualChannel === 'uid' || force ? <label className="provider-checkbox provider-checkbox--acknowledge"><input type="checkbox" checked={acknowledged} onChange={event => setAcknowledged(event.target.checked)} /><span>{force ? 'Я понимаю последствия принудительной активации и подтверждаю аккаунт и тариф.' : 'Я проверил полный UID, личный аккаунт и тариф и понимаю указанные ограничения.'}</span></label> : <p className="provider-field-hint">Подписка будет зачислена на аккаунт, указанный в Session.</p>}
        <div className="provider-confirm-dialog__actions"><button type="button" className="provider-button provider-button--secondary" onClick={() => setConfirmation(null)}>Вернуться</button><button type="button" className="provider-button" onClick={() => void activate()} disabled={loading || ((actualChannel === 'uid' || force) && !acknowledged)}>Подтвердить активацию</button></div>
      </> : null}
    </dialog>
  </div>;
}
