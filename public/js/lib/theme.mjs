/* global document, window */
import { setIcon } from './dom.mjs';

const KEY = 'cfta-theme';
const ORDER = ['system', 'light', 'dark'];
const LABELS = { system: 'sistema', light: 'claro', dark: 'oscuro' };
const ICONS = { system: 'monitor', light: 'sun', dark: 'moon' };

function read() {
  try {
    const v = window.localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' ? v : 'system';
  } catch {
    return 'system';
  }
}

function apply(mode) {
  const root = document.documentElement;
  if (mode === 'system') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', mode);
  try {
    if (mode === 'system') window.localStorage.removeItem(KEY);
    else window.localStorage.setItem(KEY, mode);
  } catch {
    /* ignore: the choice just won't persist */
  }
}

/** Wire every [data-theme-toggle] button: cycles sistema -> claro -> oscuro. */
export function initThemeToggle() {
  const buttons = Array.from(document.querySelectorAll('[data-theme-toggle]'));
  const render = (mode) => {
    for (const b of buttons) {
      const next = ORDER[(ORDER.indexOf(mode) + 1) % ORDER.length];
      b.setAttribute('aria-label', `Tema: ${LABELS[mode]}. Cambiar a ${LABELS[next]}`);
      b.title = `Tema: ${LABELS[mode]}`;
      setIcon(b.querySelector('[data-theme-icon]'), ICONS[mode]);
    }
  };
  let mode = read();
  render(mode);
  for (const b of buttons) {
    b.addEventListener('click', () => {
      mode = ORDER[(ORDER.indexOf(mode) + 1) % ORDER.length];
      apply(mode);
      render(mode);
    });
  }
}
