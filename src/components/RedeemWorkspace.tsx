import { useState, type FormEvent } from 'react';
import { providerMessage } from '../lib/providerApi';
import { canActivate, redeemStatus, type RedeemActivationInput, type RedeemCard, type RedeemServiceLevel } from '../lib/providerTypes';
import { useRedeemActivation } from '../lib/useRedeemActivation';
import { isUuid } from '../lib/validation';
import ClaudeAccountField from './ClaudeAccountField';
import ProviderActivation from './ProviderActivation';
import ProviderRefreshPanel from './ProviderRefreshPanel';
import { Alert, Button, Icon } from './ui';

interface Props { card: RedeemCard; cardKey: string; onReset: () => void; }

export default function RedeemWorkspace({ card: initialCard, cardKey, onReset }: Props) {
  const state = useRedeemActivation(cardKey, initialCard);
  const refreshContent = state.card.app === 'gpt' || state.card.use_status === 1 || redeemStatus(state.card) === 'activation.verify_failed'
    ? <ProviderRefreshPanel card={state.card} cardKey={cardKey} presentation={state.card.app === 'gpt' ? 'provider' : 'claude'} /> : null;
  const claude = state.card.app === 'claude' || state.card.app === 'claude_s';

  return <>
    {claude ? <ClaudeProviderForm {...state} cardKey={cardKey} onReset={onReset} /> : <ProviderActivation
      card={state.card} cardKey={cardKey} busy={state.busy} error={state.error} blocked={state.uncertain}
      serviceLevel={state.serviceLevel} cooldownRemaining={state.cooldownRemaining}
      onActivate={state.activate} onRefresh={() => void state.refresh()} onReset={onReset} refreshContent={refreshContent}
    />}
    {claude ? refreshContent : null}
    {state.requestId ? <p className="field-hint" style={{ margin: '14px 0 0', overflowWrap: 'anywhere' }}>Номер запроса для поддержки: <code>{state.requestId}</code></p> : null}
  </>;
}

interface ClaudeProps {
  card: RedeemCard;
  cardKey: string;
  busy: boolean;
  error: string;
  uncertain: boolean;
  serviceLevel: RedeemServiceLevel;
  cooldownRemaining?: number | null;
  activate: (input: RedeemActivationInput) => Promise<void>;
  refresh: () => Promise<void>;
  onReset: () => void;
}

function ClaudeProviderForm({ card, cardKey, busy, error, uncertain, serviceLevel, cooldownRemaining, activate, refresh, onReset }: ClaudeProps) {
  const [mode, setMode] = useState<'session' | 'uid'>(card.app === 'claude_s' ? 'session' : 'uid');
  const [value, setValue] = useState('');
  const [prepared, setPrepared] = useState<RedeemActivationInput | null>(null);
  const [localError, setLocalError] = useState('');
  const [ageConfirmed, setAgeConfirmed] = useState(false);
  // An empty banner alias cannot establish a Pro exemption from the Max age rule.
  const ageCheckRequired = card.service_product !== 'claudepro';
  const knownMax = card.service_product === 'claude5x' || card.service_product === 'claude20x';
  const eligible = canActivate(card) && !uncertain;
  const status = redeemStatus(card);
  const completed = card.use_status === 1;

  function prepare(event: FormEvent) {
    event.preventDefault();
    if (busy || !eligible) return;
    setLocalError('');
    setAgeConfirmed(false);
    const credential = value.trim();
    if (mode === 'session') {
      if (!credential.startsWith('sk-ant-sid') || credential.length > 2000) {
        setLocalError('Вставьте полный Claude Session Key, начинающийся с sk-ant-sid, не более 2000 символов.'); return;
      }
      setPrepared({ session_info: credential });
    } else {
      if (!isUuid(credential)) { setLocalError('Введите полный Organization ID аккаунта Claude.'); return; }
      setPrepared({ uid: credential.toLowerCase() });
    }
  }

  async function submit() {
    if (!prepared || busy || !eligible || (mode === 'uid' && ageCheckRequired && !ageConfirmed)) return;
    const input = prepared;
    setValue(''); setPrepared(null);
    await activate(input);
  }

  return <section className="card-panel activation-card">
    <div className="section-title"><h2>{completed ? 'Активация Claude завершена' : prepared ? 'Шаг 3: подтвердите активацию' : 'Шаг 2: ваш аккаунт Claude'}</h2>
      <button className="text-button" onClick={onReset} disabled={busy}><Icon name="back" size={14} /> Другой ключ</button>
    </div>
    <p className="muted">{prepared ? 'Проверьте данные перед зачислением подписки.' : completed ? 'Войдите в Claude заново и проверьте свой тариф.' : 'Укажите данные аккаунта для зачисления подписки.'}</p>
    <Alert tone={completed ? 'success' : eligible ? 'success' : status === 'activation.processing' || status === 'activation.cooldown' ? 'warning' : 'info'}>
      {eligible ? 'Ключ доступен.' : providerMessage(status, card.status_hint)} Тариф: <strong>{card.gift_name}</strong>
    </Alert>
    {serviceLevel === 'unstable' || serviceLevel === 'abnormal' ? <Alert tone="warning">{serviceLevel === 'unstable' ? 'Сервис работает нестабильно. Возможны задержки.' : 'У поставщика наблюдаются ошибки зачисления. Рекомендуем повторить позже.'}</Alert> : null}
    {status === 'activation.cooldown' ? <p className="field-hint" role="status">{cooldownRemaining == null ? 'Время ожидания пока неизвестно. Проверяем состояние ключа.' : cooldownRemaining > 0 ? `Повторная проверка через ${cooldownRemaining} сек.` : 'Пауза закончилась. Ожидаем подтверждения доступности ключа.'}</p> : null}
    {error || localError ? <Alert tone="error">{localError || error}</Alert> : null}
    {uncertain ? <Alert tone="warning">Запрос мог быть принят поставщиком. Проверяем состояние ключа перед новой попыткой.</Alert> : null}
    {eligible ? prepared ? <>
      <dl className="summary-list"><div><dt>Тариф</dt><dd>{card.gift_name}</dd></div><div><dt>Ключ</dt><dd className="code">{cardKey}</dd></div>
        <div><dt>{mode === 'uid' ? 'Organization ID' : 'Аккаунт'}</dt><dd className="code">{'uid' in prepared ? prepared.uid : 'Будет определён по Session Key'}</dd></div>
      </dl>
      <p className="field-hint">{mode === 'uid' ? 'Аккаунт не проверяется заранее. Убедитесь, что Organization ID верен, аккаунт доступен и не имеет подписки. Ошибка может привести к использованию ключа без зачисления.' : 'Поставщик проверит аккаунт перед использованием ключа.'}</p>
      {mode === 'uid' && ageCheckRequired ? <label className="checkbox-field"><input type="checkbox" checked={ageConfirmed} onChange={event => setAgeConfirmed(event.target.checked)} /><span>{knownMax ? 'Я подтверждаю, что аккаунт Claude зарегистрирован не менее 30 суток назад.' : 'Если ключ предназначен для Claude Max, я подтверждаю, что аккаунт зарегистрирован не менее 30 суток назад.'}</span></label> : null}
      <div className="form-actions"><Button onClick={() => void submit()} loading={busy} disabled={mode === 'uid' && ageCheckRequired && !ageConfirmed}><Icon name="arrow" /> Активировать подписку</Button><Button variant="secondary" onClick={() => setPrepared(null)} disabled={busy}>Изменить аккаунт</Button></div>
    </> : <form onSubmit={prepare} noValidate>
      {card.app !== 'claude_s' ? <label className="field" htmlFor="redeem-claude-mode"><span>Способ активации</span><select id="redeem-claude-mode" className="input" value={mode} disabled={busy} onChange={event => { setMode(event.target.value as 'session' | 'uid'); setValue(''); setLocalError(''); setAgeConfirmed(false); }}><option value="uid">Organization ID</option><option value="session">Session Key</option></select></label> : null}
      {mode === 'uid' ? <ClaudeAccountField id="redeem-claude-uid" value={value} onChange={event => setValue(event.target.value)} placeholder="550e8400-e29b-41d4-a716-446655440000" maxLength={64} autoComplete="off" spellCheck={false} disabled={busy} /> : <>
        <label className="field" htmlFor="redeem-claude-session"><span><span className="required">*</span> Claude Session Key</span><input id="redeem-claude-session" className="input" type="password" value={value} onChange={event => setValue(event.target.value)} placeholder="sk-ant-sid…" maxLength={2000} autoComplete="off" spellCheck={false} disabled={busy} /></label>
        <p className="field-hint">Войдите на claude.ai → F12 → Application → Cookies → sessionKey. Скопируйте полное значение. После отправки поле очищается.</p>
      </>}
      {ageCheckRequired ? <p className="field-hint">Для Claude Max 5x/20x аккаунт должен быть зарегистрирован не менее 30 суток назад. Для Claude Pro это ограничение не применяется.</p> : null}
      <Button type="submit" loading={busy}><Icon name="arrow" /> Продолжить</Button>
    </form> : <>
      {card.account || card.completed_at ? <dl className="summary-list">{card.account ? <div><dt>Аккаунт</dt><dd className="code">{card.account}</dd></div> : null}{completed && card.completed_at ? <div><dt>Дата активации</dt><dd><time dateTime={card.completed_at}>{card.completed_at}</time></dd></div> : null}</dl> : null}
      <div className="form-actions">{completed ? <a className="button button--primary" href="https://claude.ai" target="_blank" rel="noreferrer">Открыть Claude <Icon name="external" /></a> : null}<Button variant="secondary" onClick={() => void refresh()} loading={busy}><Icon name="refresh" /> Обновить статус</Button></div>
    </>}
  </section>;
}
