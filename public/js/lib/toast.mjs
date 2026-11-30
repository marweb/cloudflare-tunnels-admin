/* global document, setTimeout, clearTimeout */
import { h, icon } from './dom.mjs';

const ICONS = { success: 'check-circle', error: 'alert-circle', warning: 'alert', info: 'info' };
const MAX_VISIBLE = 4;

/**
 * Show a toast. The container has aria-live="polite"; errors also get role="alert".
 * @param {{type?: 'success'|'error'|'warning'|'info', title: string, message?: string, timeout?: number}} opts
 */
export function toast({ type = 'info', title, message = '', timeout } = {}) {
  const root = document.getElementById('toasts');
  if (!root) return;
  const duration = timeout ?? (type === 'error' ? 8000 : type === 'warning' ? 10000 : 4500);

  const closeBtn = h('button', { type: 'button', class: 'btn btn--ghost btn--icon btn--sm toast__close', attrs: { 'aria-label': 'Cerrar notificación' } }, icon('x'));
  const el = h(
    'div',
    { class: `toast toast--${type}`, attrs: type === 'error' ? { role: 'alert' } : {} },
    icon(ICONS[type] || 'info'),
    h('div', { class: 'toast__body' }, h('p', { class: 'toast__title', text: title }), message ? h('p', { class: 'toast__msg', text: message }) : null),
    closeBtn,
  );

  let timer;
  const remove = () => {
    clearTimeout(timer);
    if (!el.isConnected || el.classList.contains('is-leaving')) return;
    el.classList.add('is-leaving');
    el.addEventListener('animationend', () => el.remove(), { once: true });
    setTimeout(() => el.remove(), 400);
  };
  const arm = () => {
    clearTimeout(timer);
    if (duration > 0) timer = setTimeout(remove, duration);
  };
  closeBtn.addEventListener('click', remove);
  el.addEventListener('mouseenter', () => clearTimeout(timer));
  el.addEventListener('mouseleave', arm);
  el.addEventListener('focusin', () => clearTimeout(timer));
  el.addEventListener('focusout', arm);

  root.append(el);
  while (root.children.length > MAX_VISIBLE) root.firstElementChild.remove();
  arm();
}
