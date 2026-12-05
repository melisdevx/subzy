import { Icon } from './ui';
import './TelegramLinks.css';

const links = [
  { label: 'Новости', icon: 'megaphone', handle: '@subzysoft', href: 'https://t.me/subzysoft', description: 'Telegram-канал с новостями' },
  { label: 'Купить подписку', icon: 'shopping-bag', handle: '@subzy_magazine_bot', href: 'https://t.me/subzy_magazine_bot', description: 'Telegram-бот для покупок' },
  { label: 'Поддержка', icon: 'headset', handle: '@subzy000', href: 'https://t.me/subzy000', description: 'Поддержка в Telegram' },
];

export function TelegramLinks() {
  return (
    <nav className="telegram-links" aria-label="Subzy в Telegram">
      {links.map(link => (
        <a
          key={link.href}
          className="telegram-link"
          href={link.href}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`${link.label} — ${link.description} ${link.handle} (в новой вкладке)`}
        >
          <span className="telegram-link__icon"><Icon name={link.icon} size={19} /></span>
          <span className="telegram-link__text">
            <span className="telegram-link__label">{link.label}</span>
            <span className="telegram-link__handle">{link.handle}</span>
          </span>
          <span className="telegram-link__arrow"><Icon name="external" size={14} /></span>
        </a>
      ))}
    </nav>
  );
}
