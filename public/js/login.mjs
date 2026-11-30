/* global document, window, fetch, setInterval, clearInterval */
import { csrfToken, setCsrfToken } from './lib/api.mjs';
import { refs, setIcon, setLoading } from './lib/dom.mjs';
import { initThemeToggle } from './lib/theme.mjs';

initThemeToggle();

const form = document.getElementById('login-form');
const errorBox = document.getElementById('login-error');
const errorRefs = refs(errorBox);
const submit = document.getElementById('login-submit');
const submitLabel = submit.querySelector('[data-ref="label"]');
const username = document.getElementById('username');
const password = document.getElementById('password');
const toggle = document.getElementById('toggle-password');
const caps = document.getElementById('caps-warning');
let lockTimer = null;

function fieldError(input, message) {
  const out = document.getElementById(`${input.id}-error`);
  out.textContent = message || '';
  if (message) input.setAttribute('aria-invalid', 'true');
  else input.removeAttribute('aria-invalid');
}

function showError(title, message) {
  errorRefs.title.textContent = title;
  errorRefs.message.textContent = message || '';
  errorBox.hidden = false;
}

function hideError() {
  errorBox.hidden = true;
}

/** Seconds until the login limiter resets, from standard rate-limit headers. */
function retryAfterSeconds(res) {
  const ra = Number(res.headers.get('retry-after'));
  if (Number.isFinite(ra) && ra > 0) return Math.ceil(ra);
  const m = /reset=(\d+)/.exec(res.headers.get('ratelimit') || '');
  return m ? Number(m[1]) : 0;
}

function lockFor(seconds, message) {
  clearInterval(lockTimer);
  let left = seconds;
  const tick = () => {
    if (left <= 0) {
      clearInterval(lockTimer);
      submit.disabled = false;
      submitLabel.textContent = 'Entrar';
      hideError();
      return;
    }
    const mm = String(Math.floor(left / 60)).padStart(2, '0');
    const ss = String(left % 60).padStart(2, '0');
    submitLabel.textContent = `Espera ${mm}:${ss}`;
    left -= 1;
  };
  submit.disabled = true;
  showError('Demasiados intentos', message);
  tick();
  lockTimer = setInterval(tick, 1000);
}

async function postLogin(body) {
  return fetch('/auth/login', {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-CSRF-Token': csrfToken() },
    body: JSON.stringify(body),
  });
}

async function refreshCsrf() {
  const res = await fetch('/auth/csrf', { credentials: 'same-origin', cache: 'no-store' });
  const data = await res.json().catch(() => ({}));
  if (data && data.csrfToken) setCsrfToken(data.csrfToken);
}

function validate() {
  let ok = true;
  fieldError(username, '');
  fieldError(password, '');
  if (!password.value) {
    fieldError(password, 'Escribe tu contraseña');
    ok = false;
  }
  if (!username.value.trim()) {
    fieldError(username, 'Escribe tu usuario');
    ok = false;
  }
  if (!ok) (username.value.trim() ? password : username).focus();
  return ok;
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (submit.disabled) return;
  hideError();
  if (!validate()) return;

  setLoading(submit, true);
  const body = { username: username.value.trim(), password: password.value };
  let res;
  let data = {};
  try {
    res = await postLogin(body);
    data = await res.json().catch(() => ({}));
    if (res.status === 403 && data.code === 'CSRF_INVALID') {
      // Session expired while the page was open: get a fresh token and retry once.
      await refreshCsrf();
      res = await postLogin(body);
      data = await res.json().catch(() => ({}));
    }
  } catch {
    setLoading(submit, false);
    showError('Sin conexión', 'Error de conexión con el servidor. Comprueba la red e inténtalo de nuevo.');
    return;
  }

  if (res.ok && data.success) {
    submitLabel.textContent = 'Entrando…';
    const dest = typeof data.redirectTo === 'string' && data.redirectTo.startsWith('/') && !data.redirectTo.startsWith('//') ? data.redirectTo : '/';
    window.location.assign(dest);
    return;
  }

  setLoading(submit, false);
  if (res.status === 429) {
    const secs = retryAfterSeconds(res);
    const msg = data.error || 'Demasiados intentos de inicio de sesión. Espera 15 minutos e inténtalo de nuevo.';
    if (secs > 0) lockFor(secs, msg);
    else showError('Demasiados intentos', msg);
    return;
  }
  if (res.status === 401) {
    showError('Credenciales incorrectas', data.error || 'Usuario o contraseña incorrectos');
    password.value = '';
    password.focus();
    return;
  }
  showError('No se pudo iniciar sesión', data.error || `Error ${res.status}`);
});

for (const input of [username, password]) {
  input.addEventListener('input', () => {
    if (input.getAttribute('aria-invalid') === 'true') fieldError(input, '');
  });
}

toggle.addEventListener('click', () => {
  const show = password.type === 'password';
  password.type = show ? 'text' : 'password';
  toggle.setAttribute('aria-pressed', String(show));
  toggle.setAttribute('aria-label', show ? 'Ocultar contraseña' : 'Mostrar contraseña');
  setIcon(toggle.querySelector('svg'), show ? 'eye-off' : 'eye');
  password.focus();
});

const capsCheck = (e) => {
  if (typeof e.getModifierState === 'function') caps.hidden = !e.getModifierState('CapsLock');
};
password.addEventListener('keydown', capsCheck);
password.addEventListener('keyup', capsCheck);
password.addEventListener('blur', () => {
  caps.hidden = true;
});
