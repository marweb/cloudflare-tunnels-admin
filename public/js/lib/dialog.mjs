/* global document */
/**
 * Modal dialogs on top of native <dialog>.showModal(): the rest of the page
 * becomes inert, Escape closes (unless busy). Adds: focus trap with wrap-around,
 * focus restore to the opener, backdrop click to close, [data-close] buttons.
 */

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const visible = (el) => !el.hidden && el.offsetParent !== null;

export function focusables(root) {
  return Array.from(root.querySelectorAll(FOCUSABLE)).filter(visible);
}

/**
 * @param {HTMLDialogElement} dialog
 * @param {{onClose?: () => void, isBusy?: () => boolean, initialFocus?: () => HTMLElement|null}} [opts]
 */
export function createModal(dialog, opts = {}) {
  let opener = null;
  let downOnBackdrop = false;

  const close = () => {
    if (dialog.open) dialog.close();
  };

  dialog.addEventListener('cancel', (e) => {
    if (opts.isBusy && opts.isBusy()) e.preventDefault();
  });

  dialog.addEventListener('close', () => {
    if (opts.onClose) opts.onClose();
    if (opener && opener.isConnected && typeof opener.focus === 'function') opener.focus();
    opener = null;
  });

  // Click on the backdrop (the dialog box itself, outside its content) closes.
  dialog.addEventListener('pointerdown', (e) => {
    downOnBackdrop = e.target === dialog;
  });
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog && downOnBackdrop && !(opts.isBusy && opts.isBusy())) close();
    downOnBackdrop = false;
    const closer = e.target.closest('[data-close]');
    if (closer && dialog.contains(closer) && !(opts.isBusy && opts.isBusy())) close();
  });

  // Focus trap with wrap-around (showModal already makes the page inert).
  dialog.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    const items = focusables(dialog);
    if (items.length === 0) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  });

  return {
    open() {
      opener = document.activeElement;
      if (!dialog.open) dialog.showModal();
      const target = (opts.initialFocus && opts.initialFocus()) || focusables(dialog)[0];
      if (target) target.focus();
    },
    close,
    get isOpen() {
      return dialog.open;
    },
  };
}
