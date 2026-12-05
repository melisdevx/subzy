import { useState, type FormEvent } from 'react';
import { api } from '../lib/api';
import type { AccountCredential, AccountInspection, Vendor } from '../lib/types';
import { isUuid } from '../lib/validation';
import { Alert, Button } from './ui';

interface AccountInspectorProps {
  configured: boolean;
}

type InspectionView = Pick<AccountInspection, 'id' | 'identifier' | 'plan'>;
type CredentialMode = 'id' | 'token' | 'session';

export function AccountInspector({ configured }: AccountInspectorProps) {
  const [vendor, setVendor] = useState<Vendor>('claude');
  const [mode, setMode] = useState<CredentialMode>('id');
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<InspectionView | null>(null);

  function changeVendor(next: Vendor) {
    setVendor(next);
    setMode('id');
    setValue('');
    setResult(null);
    setError(null);
  }

  function changeMode(next: CredentialMode) {
    setMode(next);
    setValue('');
    setResult(null);
    setError(null);
  }

  async function inspect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !configured) return;
    setError(null);
    setResult(null);

    try {
      let credential: AccountCredential;
      if (vendor === 'chatgpt' && mode === 'token') {
        const token = value.trim();
        if (!token) throw new Error('Вставьте токен доступа ChatGPT.');
        credential = { access_token: token };
      } else {
        let id = value.trim();
        if (vendor === 'grok' && mode === 'session') {
          let session: unknown;
          try {
            session = JSON.parse(value);
          } catch {
            throw new Error('Не удалось прочитать JSON сеанса Grok. Проверьте, что скопировали его полностью.');
          }
          if (!session || typeof session !== 'object' || !('userId' in session) || typeof session.userId !== 'string') {
            throw new Error('JSON сеанса Grok должен содержать поле userId.');
          }
          id = session.userId.trim();
        }
        if (!isUuid(id)) throw new Error('Введите UUID аккаунта с корректными версией и вариантом.');
        credential = { id: id.toLowerCase() };
      }

      setBusy(true);
      // Session documents and access tokens are never retained after submission.
      if (mode !== 'id') setValue('');
      const inspection = await api.inspectAccount(vendor, credential);
      setResult({ id: inspection.id, identifier: inspection.identifier, plan: inspection.plan });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Не удалось проверить аккаунт. Попробуйте позже.');
    } finally {
      setBusy(false);
    }
  }

  const fieldLabel = mode === 'session' ? 'JSON сеанса Grok' : mode === 'token' ? 'Токен доступа ChatGPT' : 'UUID аккаунта';

  return (
    <div className="stack">
      <p className="field-hint">Проверьте данные аккаунта перед активацией подписки.</p>
      <form className="stack" onSubmit={inspect}>
        <div className="field">
          <label htmlFor="inspect-vendor">Платформа</label>
          <select id="inspect-vendor" className="input" value={vendor} disabled={busy} onChange={event => changeVendor(event.target.value as Vendor)}>
            <option value="claude">Claude</option>
            <option value="chatgpt">ChatGPT</option>
            <option value="grok">Grok</option>
          </select>
        </div>

        {vendor !== 'claude' ? (
          <div className="field">
            <label htmlFor="inspect-mode">Способ проверки</label>
            <select id="inspect-mode" className="input" value={mode} disabled={busy} onChange={event => changeMode(event.target.value as CredentialMode)}>
              <option value="id">UUID аккаунта</option>
              {vendor === 'chatgpt' ? <option value="token">Токен доступа</option> : <option value="session">JSON сеанса Grok</option>}
            </select>
          </div>
        ) : null}

        <div className="field">
          <label htmlFor="inspect-account-value">{fieldLabel}</label>
          {mode === 'session' ? (
            <textarea id="inspect-account-value" className="textarea code" rows={5} value={value} disabled={busy} onChange={event => { setValue(event.target.value); setResult(null); }} placeholder='{"userId": "UUID вашего аккаунта"}' autoComplete="off" spellCheck={false} required aria-describedby="inspect-account-hint" />
          ) : (
            <input id="inspect-account-value" className="input" type={mode === 'token' ? 'password' : 'text'} value={value} disabled={busy} onChange={event => { setValue(event.target.value); setResult(null); }} placeholder={mode === 'token' ? 'Вставьте access_token из Auth Session' : 'xxxxxxxx-xxxx-4xxx-xxxx-xxxxxxxxxxxx'} maxLength={mode === 'id' ? 128 : undefined} autoComplete="off" autoCapitalize="none" spellCheck={false} required aria-describedby="inspect-account-hint" />
          )}
          <p id="inspect-account-hint" className="field-hint">
            {mode === 'session' ? 'Из JSON извлекается только userId. Полный сеанс обрабатывается в браузере.' : mode === 'token' ? 'Токен проверяет сеанс, тип аккаунта и текущий тариф. После отправки поле очищается.' : vendor === 'chatgpt' ? 'При проверке по UUID подтверждается только формат идентификатора. Текущий тариф не запрашивается.' : 'Нужен UUID личного аккаунта, для которого будет активирована подписка.'}
          </p>
        </div>

        <div className="form-actions">
          <Button type="submit" loading={busy} disabled={!configured || busy || !value.trim()}>Проверить аккаунт</Button>
        </div>
      </form>

      {error ? <Alert tone="error">{error}</Alert> : null}
      {result ? (
        <div className="stack" aria-live="polite">
          <Alert tone="success">{mode === 'token' ? 'Сеанс аккаунта успешно проверен.' : 'Идентификатор аккаунта принят для активации.'}</Alert>
          <dl className="inspection-result">
            <div><dt>UUID аккаунта</dt><dd className="code">{result.id}</dd></div>
            <div><dt>Аккаунт</dt><dd className="code">{result.identifier}</dd></div>
            {result.plan ? <div><dt>Текущий тариф</dt><dd>{result.plan}</dd></div> : null}
          </dl>
        </div>
      ) : null}
    </div>
  );
}
