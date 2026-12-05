import { useRef, useState, useSyncExternalStore } from 'react';
import type { FormEvent } from 'react';
import { api } from '../lib/api';
import type { Task } from '../lib/types';
import { isUuid, normalizeCardKey } from '../lib/validation';
import { getOperationState, resetOperation, subscribeOperations } from '../lib/operations';
import { Alert, Button, Icon } from './ui';

const statusLabels = { queued: 'В очереди', processing: 'Активация выполняется', completed: 'Активация завершена', failed: 'Активация не выполнена' };

export default function TaskPanel({ task, cardKey, pollingError, pollingPaused = false, refresh, refreshing, onReset }: { task: Task; cardKey: string; pollingError: string; pollingPaused?: boolean; refresh: () => void; refreshing: boolean; onReset: () => void }) {
  const [repairOpen, setRepairOpen] = useState(false);
  const [repairKey, setRepairKey] = useState(cardKey);
  const [credential, setCredential] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [repairError, setRepairError] = useState('');
  const operation = useSyncExternalStore(subscribeOperations, () => getOperationState('repair', task.id));
  const repaired = operation.succeeded;
  const locked = operation.uncertain;
  const repairing = busy || operation.pending;
  const [copyMessage, setCopyMessage] = useState('');
  const terminal = task.status === 'completed' || task.status === 'failed';

  async function copyTaskId() {
    try { await navigator.clipboard.writeText(task.id); setCopyMessage('Идентификатор скопирован.'); }
    catch { setCopyMessage('Выделите и скопируйте идентификатор вручную.'); }
  }

  async function repair(event: FormEvent) {
    event.preventDefault();
    if (busyRef.current || operation.pending || locked || !confirmed) return;
    setRepairError('');
    if (!isUuid(repairKey)) { setRepairError('Введите ключ, использованный при активации.'); return; }
    if (!credential.trim() || credential.length > 8192) { setRepairError('Введите полный Session Key, не более 8192 символов.'); return; }
    busyRef.current = true; setBusy(true);
    try { await api.repairTask(task.id, normalizeCardKey(repairKey), credential.trim()); }
    catch (err) { setRepairError(err instanceof Error ? err.message : 'Не удалось выполнить ручное зачисление.'); setConfirmed(false); }
    finally { setCredential(''); busyRef.current = false; setBusy(false); }
  }

  return <section className="card-panel task-card"><div className={`task-status task-status--${task.status}`}><div className="task-status__heading"><div className={`status-icon ${!terminal ? 'status-icon--pending' : ''}`}><Icon name={task.status === 'completed' ? 'check' : task.status === 'failed' ? 'warning' : 'clock'} size={18} /></div><h2>Статус задачи</h2><span className="task-status__label">{statusLabels[task.status]}</span></div><p className="muted">{task.status === 'completed' ? 'Подписка зачислена. Откройте Claude и проверьте свой тариф.' : task.status === 'failed' ? 'Сервис сообщил об ошибке активации. Сохраните идентификатор задачи для обращения к продавцу.' : pollingPaused ? 'Автопроверка приостановлена. Обновите статус вручную, когда будете готовы.' : 'Вы можете оставить эту страницу открытой. Статус обновляется каждые 4 секунды.'}</p>{task.status === 'queued' && task.queue_position != null ? <div className="queue-position">Место в очереди: <strong>{task.queue_position}</strong></div> : null}</div><dl className="summary-list"><div><dt>Тариф</dt><dd>{task.plan}</dd></div><div><dt>Идентификатор задачи</dt><dd className="task-id"><code>{task.id}</code><button className="icon-button" onClick={copyTaskId} aria-label="Скопировать идентификатор задачи"><Icon name="copy" /></button></dd></div>{task.status_text ? <div><dt>Сообщение сервиса</dt><dd>{task.status_text}</dd></div> : null}</dl>{copyMessage ? <p className="field-hint" role="status">{copyMessage}</p> : null}{pollingError ? <Alert tone="error">{pollingError} {pollingPaused ? 'Автопроверка приостановлена. Повторите проверку кнопкой «Обновить статус».' : !terminal ? 'Автоматическое обновление продолжится; также можно проверить вручную.' : 'Попробуйте проверить вручную позже.'}</Alert> : null}<div className="form-actions">{task.status === 'completed' ? <a className="button button--primary" href="https://claude.ai" target="_blank" rel="noreferrer">Открыть Claude <Icon name="external" /></a> : null}<Button variant="secondary" onClick={refresh} loading={refreshing}><Icon name="refresh" /> Обновить статус</Button>{terminal ? <Button variant="ghost" onClick={onReset} disabled={repairing}>Активировать другой ключ</Button> : null}</div>{task.status === 'completed' ? <div className="repair-section"><button className="disclosure-button" onClick={() => setRepairOpen(!repairOpen)} aria-expanded={repairOpen}>Подписка не появилась? <span>Ручное зачисление <Icon name="chevron" size={14} /></span></button>{repairOpen ? <div className="repair-content"><h3>Ручное зачисление Claude</h3><p className="muted">Используйте только для этой завершённой задачи, если подписка ещё не зачислена.</p>{repaired ? <Alert tone="success">Ручное зачисление выполнено. Проверьте подписку в Claude.</Alert> : <><form onSubmit={repair} noValidate><label className="field" htmlFor="repair-key"><span>Ключ завершённой активации</span><input id="repair-key" className="input" value={repairKey} onChange={e => setRepairKey(e.target.value)} maxLength={64} autoComplete="off" spellCheck={false} disabled={repairing} /></label><label className="field" htmlFor="repair-session"><span>Claude Session Key</span><input id="repair-session" className="input" type="password" value={credential} onChange={e => setCredential(e.target.value)} maxLength={8192} autoComplete="off" spellCheck={false} placeholder="Полное значение sessionKey" disabled={repairing} /></label><p className="field-hint">F12 → Application → Cookies → https://claude.ai → sessionKey. Значение используется только для этого запроса.</p><label className="checkbox-field"><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} disabled={locked || repairing} /><span>Я проверил аккаунт Claude: подписка ещё не зачислена.</span></label>{repairError ? <Alert tone="error">{repairError}</Alert> : null}<Button type="submit" loading={repairing} disabled={!confirmed || locked}><Icon name="refresh" /> Выполнить зачисление</Button></form>{locked ? <div className="stack"><Alert tone="warning">Запрос мог вызвать зачисление. Статус задачи не подтверждает результат этой операции. Сначала проверьте подписку в Claude.</Alert><Button variant="secondary" onClick={() => { resetOperation('repair', task.id); setRepairError(''); setConfirmed(false); }}>Проверил: подписки нет, разрешить новую попытку</Button></div> : null}</>}</div> : null}</div> : null}</section>;
}
