import { Alert, Button, Icon } from './ui';

interface Props {
  taskId: string | null;
  busy: boolean;
  error: string;
  paused: boolean;
  preview: boolean;
  onRefresh: () => void;
  onReset: () => void;
}

export default function ActivationStatus({ taskId, busy, error, paused, preview, onRefresh, onReset }: Props) {
  const state = preview || !taskId ? 'waiting' : busy ? 'checking' : error ? 'error' : 'found';
  const label = state === 'waiting' ? 'Ожидает активации' : state === 'checking' ? 'Проверяем статус' : state === 'error' ? 'Статус недоступен' : 'Задача определена';

  return (
    <section className={`status-summary status-summary--inline status-summary--${state}`} aria-busy={busy || undefined}>
      <div className="status-summary__header">
        <h2 className="status-summary__title">Статус задачи</h2>
        <span className={`status-summary__label status-chip status-chip--${state}`} role="status"><Icon name={state === 'error' ? 'warning' : state === 'found' ? 'check' : 'clock'} size={14} />{label}</span>
      </div>
      <p className="muted status-summary__description">
        {preview
          ? 'Статус появится после активации. В предпросмотре запросы не выполняются.'
          : !taskId
            ? 'Статус появится автоматически после подтверждения активации.'
            : error
              ? 'Не удалось получить актуальный статус задачи.'
              : busy
                ? 'Получаем статус задачи по вашему ключу.'
                : 'Задача определена по вашему ключу.'}
      </p>
      {error ? <Alert tone="error">{error} {paused ? 'Нажмите «Обновить статус», чтобы повторить проверку.' : 'Проверка повторится автоматически.'}</Alert> : null}
      {!preview && taskId ? (
        <div className="form-actions status-summary__actions">
          <Button variant="secondary" onClick={onRefresh} loading={busy}><Icon name="refresh" /> Обновить статус</Button>
          <Button variant="ghost" onClick={onReset}>К вводу ключа</Button>
        </div>
      ) : null}
    </section>
  );
}
