import React, { useEffect, useId, useRef, useState } from 'react';
import { COPY_FAILED_MSG, copyText } from '../lib/clipboard.js';
import { fmtWaitSeconds } from '../lib/format.js';
import { Icon } from './Icons.jsx';

export function Spinner({ size = 16, className = '' }) {
  return (
    <svg
      className={`spinner${className ? ` ${className}` : ''}`}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="9.5" stroke="currentColor" strokeOpacity="0.24" strokeWidth="2.8" />
      <path d="M12 2.5a9.5 9.5 0 0 1 9.5 9.5" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" />
    </svg>
  );
}

export function Working({ text, note, startedAt, inline = false, className = '' }) {
  const [born] = useState(() => Date.now());
  const since = startedAt ?? born;
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [since]);

  const elapsed = fmtWaitSeconds(since, now);
  if (inline) {
    return (
      <div className={`working-inline${className ? ` ${className}` : ''}`}>
        <Spinner size={15} />
        <span role="status">{text}</span>
        {elapsed && <span className="working-time" aria-hidden="true">{elapsed}</span>}
      </div>
    );
  }
  return (
    <div className={`working-box${className ? ` ${className}` : ''}`}>
      <Spinner size={18} />
      <div className="working-copy">
        <span className="working-text" role="status">{text}</span>
        {note && <span className="working-note">{note}</span>}
      </div>
      {elapsed && <span className="working-time" aria-hidden="true">{elapsed}</span>}
    </div>
  );
}

export function Banner({ tone = 'info', title, children, action }) {
  const iconEl = tone === 'warn' || tone === 'bad' ? <Icon.Warn /> : tone === 'good' ? <Icon.Check /> : <Icon.Info />;
  return (
    <div className={`banner ${tone === 'info' ? '' : tone}`} role={tone === 'bad' ? 'alert' : 'status'}>
      {iconEl}
      <div>
        {title && <strong>{title}</strong>}
        {children && <div className="banner-body">{children}</div>}
      </div>
      {action && <div style={{ flex: 'none' }}>{action}</div>}
    </div>
  );
}

export function EmptyState({ icon, title, message, action }) {
  return (
    <div className="panel empty-state">
      <div className="empty-ico">{icon || <Icon.Box />}</div>
      <h2>{title}</h2>
      <p>{message}</p>
      {action && <div className="mt-8">{action}</div>}
    </div>
  );
}

export function LoadingCards({ count = 3 }) {
  return (
    <div className="app-cards" aria-label="Loading">
      {Array.from({ length: count }).map((_, i) => (
        <div className="skeleton-card" key={i}>
          <div className="skel h24" style={{ width: '58%' }} />
          <div className="skel" style={{ width: '82%' }} />
          <div className="skel h44" />
          <div className="skel" style={{ width: '90%' }} />
          <div className="skel" style={{ width: '74%' }} />
        </div>
      ))}
    </div>
  );
}

export function CopyButton({ value, label = 'Copy', className = 'btn sm', onNotify }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef(null);
  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);
  const copy = async () => {
    const ok = await copyText(value);
    if (ok) {
      setCopied(true);
      onNotify?.('Copied to clipboard', 'good');
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1600);
    } else {
      onNotify?.(COPY_FAILED_MSG, 'warn');
    }
  };
  return (
    <button type="button" className={className} onClick={copy}>
      {copied ? <Icon.Check /> : <Icon.Copy />}
      {copied ? 'Copied' : label}
    </button>
  );
}

export function SecretInput({ id, value, onChange, placeholder, autoComplete, required, minLength, maxLength, disabled }) {
  const [show, setShow] = useState(false);
  useEffect(() => { if (!value) setShow(false); }, [value]); // a cleared form hides the next value
  return (
    <div className="secret-wrap">
      <input
        id={id}
        type={show ? 'text' : 'password'}
        value={value}
        onChange={onChange}
        placeholder={placeholder}
        autoComplete={autoComplete}
        required={required}
        minLength={minLength}
        maxLength={maxLength}
        disabled={disabled}
      />
      <button
        type="button"
        className="secret-eye"
        onClick={() => setShow((s) => !s)}
        aria-label={show ? 'Hide value' : 'Show value'}
        disabled={disabled}
      >
        {show ? <Icon.EyeOff /> : <Icon.Eye />}
      </button>
    </div>
  );
}

const FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  'a[href]',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

export function Modal({ open, onClose, title, subtitle, children, footer, returnFocusRef, closeDisabled = false }) {
  const titleId = useId();
  const cardRef = useRef(null);
  const prevFocusRef = useRef(null);
  const onCloseRef = useRef(onClose);
  const closeDisabledRef = useRef(closeDisabled);
  const returnFocusRefRef = useRef(returnFocusRef);

  onCloseRef.current = onClose;
  closeDisabledRef.current = closeDisabled;
  returnFocusRefRef.current = returnFocusRef;

  useEffect(() => {
    if (!open) return undefined;
    prevFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const card = cardRef.current;
    const focusTimer = requestAnimationFrame(() => {
      if (!card) return;
      const auto = card.querySelector('[data-autofocus]');
      if (auto instanceof HTMLElement && !auto.hasAttribute('disabled')) {
        auto.focus();
        return;
      }
      const first = card.querySelector(FOCUSABLE_SELECTOR);
      if (first instanceof HTMLElement) first.focus();
      else card.focus();
    });

    const onKey = (e) => {
      if (e.key === 'Escape') {
        if (!closeDisabledRef.current) {
          e.preventDefault();
          onCloseRef.current?.();
        }
        return;
      }
      if (e.key !== 'Tab' || !card) return;
      const items = Array.from(card.querySelectorAll(FOCUSABLE_SELECTOR)).filter(
        (el) => el instanceof HTMLElement && el.offsetParent !== null,
      );
      if (!items.length) {
        e.preventDefault();
        card.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && (document.activeElement === first || !card.contains(document.activeElement))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (document.activeElement === last || !card.contains(document.activeElement))) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      cancelAnimationFrame(focusTimer);
      window.removeEventListener('keydown', onKey);
      const target = returnFocusRefRef.current?.current || prevFocusRef.current;
      if (target instanceof HTMLElement && target.isConnected) {
        target.focus();
      }
    };
  }, [open]);

  if (!open) return null;
  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      onMouseDown={(e) => { if (!closeDisabled && e.target === e.currentTarget) onClose?.(); }}
    >
      <div className="modal-card" ref={cardRef} tabIndex={-1}>
        <div className="modal-body">
          <h2 id={titleId}>{title}</h2>
          {subtitle && <p className="muted small">{subtitle}</p>}
          {children}
        </div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>
  );
}

export function ToastList({ toasts }) {
  if (!toasts.length) return null;
  return (
    <div className="toasts" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.tone || ''}`}>{t.message}</div>
      ))}
    </div>
  );
}
