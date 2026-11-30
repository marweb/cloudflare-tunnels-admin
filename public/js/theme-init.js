/* Applies the stored theme before first paint (classic, render-blocking, tiny). */
(function () {
  'use strict';
  try {
    const t = window.localStorage.getItem('cfta-theme');
    if (t === 'light' || t === 'dark') document.documentElement.setAttribute('data-theme', t);
  } catch {
    /* storage unavailable: follow the system theme */
  }
})();
