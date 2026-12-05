import { Icon } from './ui';

export default function JzGoogleAccountGuide({ mode }: { mode: 'session' | 'id' }) {
  return <div className="jz-google__guide-content">
    <ol className="jz-google__steps">
      <li>
        <span className="jz-google__step-number" aria-hidden="true">01</span>
        <div className="jz-google__step-copy">
          <h4>Войдите в ChatGPT</h4>
          <p>Откройте нужный аккаунт в этом браузере.</p>
          <a href="https://chatgpt.com" target="_blank" rel="noopener noreferrer">Открыть ChatGPT <Icon name="external" size={14} /></a>
        </div>
      </li>
      <li>
        <span className="jz-google__step-number" aria-hidden="true">02</span>
        <div className="jz-google__step-copy">
          <h4>Откройте страницу сессии</h4>
          <p>В том же браузере, где вы вошли в ChatGPT.</p>
          <a className="button button--primary jz-google__session-link" href="https://chatgpt.com/api/auth/session" target="_blank" rel="noopener noreferrer">Открыть Session JSON <Icon name="external" size={14} /></a>
        </div>
      </li>
      <li>
        <span className="jz-google__step-number" aria-hidden="true">03</span>
        <div className="jz-google__step-copy">
          <h4>{mode === 'id' ? 'Скопируйте Account ID' : 'Вставьте и подтвердите'}</h4>
          <p>{mode === 'id' ? <>Найдите блок <code>account</code>, затем <code>id</code>; скопируйте значение без кавычек.</> : 'Скопируйте весь JSON в форму. Затем проверьте email и Account ID.'}</p>
        </div>
      </li>
    </ol>
    <div className="jz-google__guide-note">
      <Icon name="info" size={18} />
      <div><strong>Нужен только ID?</strong><p>Выберите Account ID и скопируйте <code>account.id</code> на той же странице. Нужен <code>account.id</code>, не <code>user.id</code>.</p></div>
    </div>
  </div>;
}
