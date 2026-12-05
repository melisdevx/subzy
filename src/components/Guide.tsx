import { Icon } from './ui';

const steps = [
  ['Проверьте ключ', 'Вставьте полученный ключ активации. Мы проверим его доступность и тариф.'],
  ['Войдите в Claude', 'Откройте Claude и войдите в личный аккаунт, на котором нужна подписка.'],
  ['Получите UUID аккаунта', 'Используйте UUID аккаунта из инструкции продавца ключа. Если способ получения не указан, уточните его у продавца. Email и пароль не подходят для этого поля.'],
  ['Проверьте UUID', 'Вставьте UUID в форму. Сервис проверит формат идентификатора. Пароль и Session Key для обычной активации не нужны.'],
  ['Подтвердите активацию', 'Проверьте ключ, тариф и UUID, затем нажмите «Активировать подписку».'],
  ['Дождитесь результата', 'Статус обновляется каждые 4 секунды. Если подписка не появилась после завершения, используйте ручное зачисление.'],
];

export default function Guide() {
  return <aside className="guide-panel"><h2>Инструкция</h2><p className="muted">От ключа до подписки — за несколько шагов.</p><ol className="guide-steps">{steps.map(([title, description], index) => <li key={title}><span className="guide-number">{String(index + 1).padStart(2, '0')}</span><div><h3>{title}</h3><p>{description}</p>{index === 1 ? <a className="guide-link" href="https://claude.ai" target="_blank" rel="noreferrer">Открыть Claude <Icon name="external" size={12} /></a> : null}</div></li>)}</ol><details className="help-details"><summary>Session Key для ручного зачисления</summary><p>В Claude откройте F12 → Application → Cookies → https://claude.ai. Скопируйте полное значение <code>sessionKey</code> и вставьте его только в форму ручного зачисления для завершённой задачи.</p></details></aside>;
}
