import { useState, type FormEvent, type KeyboardEvent } from 'react';
import { api } from '../lib/api';
import type { CardRecord } from '../lib/types';
import { normalizeAccount, normalizeCardKey, parseCardKeys } from '../lib/validation';
import { AccountInspector } from './AccountInspector';
import { Alert, Button } from './ui';

interface ToolsPanelProps {
  configured: boolean;
}

type ToolId = 'keys' | 'account' | 'inspect';

const tabs: { id: ToolId; label: string }[] = [
  { id: 'keys', label: 'Проверка ключей' },
  { id: 'account', label: 'Поиск по аккаунту' },
  { id: 'inspect', label: 'Проверка аккаунта' },
];

function failureMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : 'Не удалось выполнить запрос. Попробуйте позже.';
}

function CardResults({ records, caption }: { records: CardRecord[]; caption: string }) {
  if (!records.length) return <div className="empty-state" role="status">Записей не найдено.</div>;

  return (
    <div className="table-wrap" tabIndex={0} aria-label="Результаты проверки ключей">
      <table className="results-table">
        <caption>{caption}</caption>
        <thead><tr>
          <th scope="col">Ключ</th>
          <th scope="col">Платформа</th>
          <th scope="col">Тариф</th>
          <th scope="col">Привязанный аккаунт</th>
          <th scope="col">Аккаунт активации</th>
          <th scope="col">Статус</th>
          <th scope="col">Сообщение сервера</th>
          <th scope="col">Доступен</th>
          <th scope="col">Дата использования</th>
        </tr></thead>
        <tbody>{records.map(record => (
          <tr key={record.card_key}>
            <td className="code">{record.card_key}</td>
            <td>{record.vendor ?? '—'}</td>
            <td>{record.alias ?? '—'}</td>
            <td className="code">{record.specified_account ?? '—'}</td>
            <td className="code">{record.used_account_identifier ?? '—'}</td>
            <td>{record.status} · {record.status === 0 ? 'Доступен' : record.status === 1 ? 'Использован' : 'Отключён / недействителен'}</td>
            <td>{record.status_text}</td>
            <td>{record.available ? 'Да' : 'Нет'}</td>
            <td>{record.used_at ? <time dateTime={record.used_at}>{record.used_at}</time> : '—'}</td>
          </tr>
        ))}</tbody>
      </table>
    </div>
  );
}

function BatchKeyQuery({ configured }: ToolsPanelProps) {
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [records, setRecords] = useState<CardRecord[] | null>(null);

  async function query(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !configured) return;
    setError(null);
    setRecords(null);
    try {
      const keys = parseCardKeys(value);
      setBusy(true);
      setRecords(await api.batchQuery(keys));
    } catch (cause) {
      setError(failureMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  const count = new Set(value.split(/[\s,;]+/).filter(Boolean).map(normalizeCardKey)).size;

  return (
    <div className="stack">
      <form className="stack" onSubmit={query}>
        <div className="field">
          <label htmlFor="batch-card-keys">Ключи активации</label>
          <textarea id="batch-card-keys" className="textarea code" rows={5} value={value} disabled={busy} onChange={event => { setValue(event.target.value); setRecords(null); }} placeholder="Вставьте ключи, каждый с новой строки" autoComplete="off" autoCapitalize="none" spellCheck={false} required aria-describedby="batch-key-hint" />
          <p id="batch-key-hint" className="field-hint">От 1 до 100 UUID. Можно разделять пробелом, запятой или переносом строки. Повторы удаляются. {count ? `Уникальных ключей: ${count}.` : ''}</p>
        </div>
        <div className="form-actions"><Button type="submit" loading={busy} disabled={!configured || busy || !value.trim()}>Проверить ключи</Button></div>
      </form>
      {error ? <Alert tone="error">{error}</Alert> : null}
      {records ? <CardResults records={records} caption={`Результат проверки: ${records.length}`} /> : null}
    </div>
  );
}

function AccountCardQuery({ configured }: ToolsPanelProps) {
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [records, setRecords] = useState<CardRecord[] | null>(null);

  async function query(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !configured) return;
    setError(null);
    setRecords(null);
    try {
      const account = normalizeAccount(value);
      setBusy(true);
      setValue(account);
      setRecords(await api.accountQuery(account));
    } catch (cause) {
      setError(failureMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack">
      <form className="stack" onSubmit={query}>
        <div className="field">
          <label htmlFor="query-account">Аккаунт активации</label>
          <input id="query-account" className="input" type="text" value={value} disabled={busy} onChange={event => { setValue(event.target.value); setRecords(null); }} placeholder="UUID, email или +77001234567" maxLength={128} autoComplete="off" autoCapitalize="none" spellCheck={false} required aria-describedby="query-account-hint" />
          <p id="query-account-hint" className="field-hint">Поиск возвращает последнюю завершённую активацию этого аккаунта.</p>
        </div>
        <div className="form-actions"><Button type="submit" loading={busy} disabled={!configured || busy || !value.trim()}>Найти ключ</Button></div>
      </form>
      {error ? <Alert tone="error">{error}</Alert> : null}
      {records ? <CardResults records={records} caption="Последняя завершённая активация" /> : null}
    </div>
  );
}

export function ToolsPanel({ configured }: ToolsPanelProps) {
  const [active, setActive] = useState<ToolId>('keys');

  function navigateTabs(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let next: number;
    if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
    else if (event.key === 'ArrowLeft') next = (index + tabs.length - 1) % tabs.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = tabs.length - 1;
    else return;
    event.preventDefault();
    setActive(tabs[next].id);
    document.getElementById(`tool-tab-${tabs[next].id}`)?.focus();
  }

  return (
    <div className="stack">
      <div className="tool-tabs" role="tablist" aria-label="Инструменты активации">
        {tabs.map((tab, index) => (
          <button key={tab.id} id={`tool-tab-${tab.id}`} className={`tool-tab${active === tab.id ? ' active' : ''}`} type="button" role="tab" aria-selected={active === tab.id} aria-controls={`tool-panel-${tab.id}`} tabIndex={active === tab.id ? 0 : -1} onClick={() => setActive(tab.id)} onKeyDown={event => navigateTabs(event, index)}>{tab.label}</button>
        ))}
      </div>
      <div id="tool-panel-keys" className="tool-panel" role="tabpanel" aria-labelledby="tool-tab-keys" hidden={active !== 'keys'}><BatchKeyQuery configured={configured} /></div>
      <div id="tool-panel-account" className="tool-panel" role="tabpanel" aria-labelledby="tool-tab-account" hidden={active !== 'account'}><AccountCardQuery configured={configured} /></div>
      <div id="tool-panel-inspect" className="tool-panel" role="tabpanel" aria-labelledby="tool-tab-inspect" hidden={active !== 'inspect'}><AccountInspector configured={configured} /></div>
    </div>
  );
}
