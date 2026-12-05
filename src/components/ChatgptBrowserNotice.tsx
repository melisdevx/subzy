import { Icon } from './ui';
import './ChatgptBrowserNotice.css';

export default function ChatgptBrowserNotice({ variant = 'default' }: { variant?: 'default' | 'provider' | 'compact' }) {
  if (variant === 'compact') return <div className="chatgpt-browser-notice chatgpt-browser-notice--compact" role="note">
    <Icon name="warning" size={18} />
    <div>
      <strong className="chatgpt-browser-notice__title">Перед активацией</strong>
      <p>Войдите в нужный аккаунт <a href="https://chatgpt.com" target="_blank" rel="noopener noreferrer">ChatGPT</a> в Chrome или Safari. Не используйте Яндекс или Mail.ru.</p>
    </div>
  </div>;
  const noticeClass = variant === 'provider' ? 'provider-notice provider-notice--warning' : 'notice notice--warning';
  return <div className={`${noticeClass} chatgpt-browser-notice`} role="note">
    <Icon name="warning" size={variant === 'provider' ? 15 : 16} />
    <div>
      <strong className="chatgpt-browser-notice__title">ЧИТАЙТЕ ВНИМАТЕЛЬНО КАЖДЫЙ ПУНКТ!</strong>
      <p>Войдите в свой личный аккаунт <a href="https://chatgpt.com" target="_blank" rel="noopener noreferrer">chatgpt.com</a> в браузере. Браузер не должен быть Яндексом или Mail.ru. Если оформлять подписку через РФ браузер, то подписка не пройдёт!</p>
    </div>
  </div>;
}
