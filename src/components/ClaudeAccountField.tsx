import { useEffect, useId, useRef, useState } from 'react';
import type { InputHTMLAttributes } from 'react';
import { Icon } from './ui';
import './ClaudeAccountField.css';

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, 'id'> & { id: string };

export default function ClaudeAccountField({ id, ...inputProps }: Props) {
  const [open, setOpen] = useState(false);
  const helpId = useId();
  const fieldRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    // Collapse after the click: doing so on pointerdown or blur can move the
    // submit button before pointerup and swallow the user's first click.
    const dismissOutside = (event: MouseEvent) => {
      if (event.target instanceof Node && !fieldRef.current?.contains(event.target)) setOpen(false);
    };
    const dismissEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('click', dismissOutside);
    document.addEventListener('keydown', dismissEscape);
    return () => {
      document.removeEventListener('click', dismissOutside);
      document.removeEventListener('keydown', dismissEscape);
    };
  }, [open]);

  function closeHelp() {
    setOpen(false);
    triggerRef.current?.focus();
  }

  return (
    <div className="field claude-account-field" ref={fieldRef}>
      <div className="claude-account-field__label-row">
        <label htmlFor={id}><span className="required">*</span> UUID аккаунта Claude</label>
        <button ref={triggerRef} type="button" className="claude-account-field__help" aria-expanded={open} aria-controls={helpId} onClick={() => setOpen(previous => !previous)}>
          <Icon name="help" size={14} /> Как получить? <span className={open ? 'claude-account-field__chevron is-open' : 'claude-account-field__chevron'}><Icon name="chevron" size={12} /></span>
        </button>
      </div>
      <div id={helpId} className="claude-account-field__instruction" role="region" aria-label="Как получить Organization ID" hidden={!open}>
        <div className="claude-account-field__instruction-header">
          <p><span aria-hidden="true">📍</span> Найти свой Organization ID можно здесь:</p>
          <button type="button" className="claude-account-field__close" aria-label="Закрыть подсказку" onClick={closeHelp}><Icon name="close" size={14} /></button>
        </div>
        <a href="https://claude.ai/settings/account" target="_blank" rel="noopener noreferrer" className="claude-account-field__link">
          <span>https://claude.ai/settings/account</span><Icon name="external" size={13} />
        </a>
        <p className="claude-account-field__note">Сначала войдите в свой аккаунт на сайте <a href="https://claude.ai/login" target="_blank" rel="noopener noreferrer">https://claude.ai/login</a> , и только потом открывайте верхнюю ссылку</p>
      </div>
      <input {...inputProps} id={id} className={`input ${inputProps.className ?? ''}`} />
    </div>
  );
}
