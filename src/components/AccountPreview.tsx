import { Alert, Button, Icon } from './ui';
import ClaudeAccountField from './ClaudeAccountField';

export default function AccountPreview() {
  return (
    <section className="card-panel activation-card account-preview">
      <div className="section-title">
        <h2 className="account-preview__title">Шаг 2: Вставьте в нижнее поле <span className="account-preview__identifier">Organization ID</span> вашего аккаунта Claude.</h2>
        <button className="text-button" onClick={() => { window.location.hash = 'activation'; }}>
          <Icon name="back" size={14} /> К вводу ключа
        </button>
      </div>
      <Alert tone="info">Предпросмотр второго шага. Проверка ключа и активация здесь не выполняются.</Alert>
      <form onSubmit={event => event.preventDefault()}>
        <ClaudeAccountField id="preview-claude-account" placeholder="550e8400-e29b-41d4-a716-446655440000" autoComplete="off" spellCheck={false} maxLength={64} />
        <Button type="submit" disabled><Icon name="search" /> Проверить UUID</Button>
      </form>
    </section>
  );
}
