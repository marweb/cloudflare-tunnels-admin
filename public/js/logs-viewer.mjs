/* global document, window, Blob, URL, requestAnimationFrame, setTimeout */
/**
 * Logs viewer: loads the last N lines over HTTP, then streams live lines over
 * Socket.io (`logs:subscribe` / `logs:line` / `logs:unsubscribe`). Supports
 * pause (buffers), autoscroll, filter, clear and download.
 */
import { api } from './lib/api.mjs';
import { createModal } from './lib/dialog.mjs';
import { $, debounce, h, setLoading, setText } from './lib/dom.mjs';
import { formatNumber, plural } from './lib/format.mjs';

const MAX_LINES = 5000;
const MAX_PAUSED_BUFFER = 5000;
const ANSI_RE = new RegExp(String.fromCharCode(27) + '\\[[0-9;]*[A-Za-z]', 'g');
const DEDUPE_WINDOW_MS = 3000;

function levelOf(line) {
  if (/\b(ERR|ERROR|FATAL|PANIC)\b/.test(line)) return 'err';
  if (/\b(WRN|WARN|WARNING)\b/.test(line)) return 'warn';
  if (/\b(DBG|DEBUG|TRACE)\b/.test(line)) return 'debug';
  return '';
}

/** @param {{getSocket: () => any}} deps */
export function createLogsViewer(deps) {
  const dialog = document.getElementById('logs-dialog');
  const view = document.getElementById('logs-view');
  const nameEl = $('[data-ref="name"]', dialog);
  const filterInput = document.getElementById('logs-filter');
  const linesSelect = document.getElementById('logs-lines');
  const pauseBtn = document.getElementById('logs-pause');
  const pauseLabel = $('[data-ref="label"]', pauseBtn);
  const autoBtn = document.getElementById('logs-autoscroll');
  const reloadBtn = document.getElementById('logs-reload');
  const clearBtn = document.getElementById('logs-clear');
  const downloadBtn = document.getElementById('logs-download');
  const badge = document.getElementById('logs-stream-badge');
  const countEl = document.getElementById('logs-count');
  const noteEl = document.getElementById('logs-note');

  let name = null;
  let lines = []; // all received lines (text)
  let pending = []; // lines waiting for the next animation frame
  let paused = [];
  let isPaused = false;
  let autoscroll = true;
  let filter = '';
  let flushQueued = false;
  let dedupe = null; // {set, until}
  let loadSeq = 0;
  let streamEnded = false; // server said the container stopped (LOGS_ENDED)

  const modal = createModal(dialog, {
    initialFocus: () => filterInput,
    onClose: () => {
      unsubscribe();
      name = null;
      lines = [];
      pending = [];
      paused = [];
      view.replaceChildren();
    },
  });

  function setStream(state, text) {
    badge.className = `badge badge--${state}`;
    setText(badge, text);
  }

  function updateCount() {
    const shown = filter ? view.querySelectorAll('.log-line:not(.is-hidden)').length : lines.length;
    setText(countEl, filter ? `${formatNumber(shown)} de ${plural(lines.length, 'línea', 'líneas')}` : plural(lines.length, 'línea', 'líneas'));
  }

  function lineEl(text) {
    const lvl = levelOf(text);
    const el = h('div', { class: lvl ? `log-line log-line--${lvl}` : 'log-line', text });
    if (filter && !text.toLowerCase().includes(filter)) el.classList.add('is-hidden');
    return el;
  }

  function emptyHint() {
    if (lines.length === 0 && !view.querySelector('.logs-empty')) {
      view.append(h('p', { class: 'logs-empty', text: 'Todavía no hay líneas de log.' }));
    }
  }

  function scrollToEnd() {
    if (autoscroll) view.scrollTop = view.scrollHeight;
  }

  function flush() {
    flushQueued = false;
    if (pending.length === 0) return;
    const empty = view.querySelector('.logs-empty');
    if (empty) empty.remove();
    const frag = document.createDocumentFragment();
    for (const text of pending) frag.append(lineEl(text));
    pending = [];
    view.append(frag);
    let extra = view.childElementCount - MAX_LINES;
    while (extra-- > 0) view.firstElementChild.remove();
    updateCount();
    scrollToEnd();
  }

  function push(rawLines) {
    for (const raw of rawLines) {
      const text = String(raw).replace(ANSI_RE, '').replace(/\r$/, '');
      if (!text) continue;
      lines.push(text);
      pending.push(text);
    }
    if (lines.length > MAX_LINES) lines = lines.slice(-MAX_LINES);
    if (pending.length > MAX_LINES) pending = pending.slice(-MAX_LINES);
    if (!flushQueued) {
      flushQueued = true;
      requestAnimationFrame(flush);
    }
  }

  function subscribe() {
    const socket = deps.getSocket();
    if (!socket || !socket.connected || !name) {
      setStream('warn', 'Sin transmisión en vivo');
      setText(noteEl, 'Sin conexión en tiempo real: usa Recargar para ver líneas nuevas.');
      return;
    }
    socket.emit('logs:subscribe', { name });
    setStream(isPaused ? 'warn' : 'running', isPaused ? 'En pausa' : 'En vivo');
    setText(noteEl, '');
  }

  function unsubscribe() {
    const socket = deps.getSocket();
    if (socket && socket.connected && name) socket.emit('logs:unsubscribe', { name });
  }

  async function load() {
    if (!name) return;
    const seq = ++loadSeq;
    unsubscribe();
    setLoading(reloadBtn, true);
    view.setAttribute('aria-busy', 'true');
    view.replaceChildren(h('p', { class: 'logs-empty', text: 'Cargando logs…' }));
    lines = [];
    pending = [];
    paused = [];
    streamEnded = false;
    try {
      const data = await api(`/api/tunnels/${encodeURIComponent(name)}/logs?lines=${encodeURIComponent(linesSelect.value)}`);
      if (seq !== loadSeq || !name) return;
      view.replaceChildren();
      const history = typeof data.logs === 'string' ? data.logs.split('\n') : [];
      push(history);
      flush();
      emptyHint();
      // Drop live lines that duplicate the tail we just fetched (stream may replay it).
      dedupe = { set: new Set(history.slice(-500)), until: Date.now() + DEDUPE_WINDOW_MS };
      subscribe();
    } catch (err) {
      if (seq !== loadSeq) return;
      view.replaceChildren(h('p', { class: 'logs-empty', text: err.message || 'No se pudieron cargar los logs' }));
      setStream('error', 'Error');
    } finally {
      if (seq === loadSeq) {
        setLoading(reloadBtn, false);
        view.removeAttribute('aria-busy');
      }
    }
  }

  function setPaused(p) {
    isPaused = p;
    pauseBtn.setAttribute('aria-pressed', String(p));
    setText(pauseLabel, p ? 'Reanudar' : 'Pausar');
    if (!p && paused.length) {
      const buffered = paused;
      paused = [];
      push(buffered);
    }
    const socket = deps.getSocket();
    if (socket && socket.connected) setStream(p ? 'warn' : 'running', p ? 'En pausa' : 'En vivo');
    setText(noteEl, '');
  }

  function setAutoscroll(on) {
    autoscroll = on;
    autoBtn.setAttribute('aria-pressed', String(on));
    if (on) scrollToEnd();
  }

  const applyFilter = debounce(() => {
    filter = filterInput.value.trim().toLowerCase();
    for (const el of view.querySelectorAll('.log-line')) {
      el.classList.toggle('is-hidden', Boolean(filter) && !el.textContent.toLowerCase().includes(filter));
    }
    updateCount();
  }, 150);

  // --- socket events (wired by the dashboard) ---
  function onLine(payload) {
    if (!payload || payload.name !== name) return;
    const text = String(payload.line ?? '');
    if (dedupe) {
      if (Date.now() > dedupe.until) dedupe = null;
      else if (dedupe.set.has(text)) return;
    }
    if (isPaused) {
      paused.push(text);
      if (paused.length > MAX_PAUSED_BUFFER) paused.shift();
      setText(noteEl, `${plural(paused.length, 'línea nueva', 'líneas nuevas')} en pausa`);
      return;
    }
    push([text]);
  }

  function onError(payload) {
    if (!payload || payload.name !== name) return;
    if (payload.code === 'LOGS_ENDED') {
      streamEnded = true;
      setStream('warn', 'Transmisión detenida');
      setText(noteEl, `${String(payload.error || 'La transmisión de logs terminó')}. Se reanudará cuando el túnel vuelva a estar en marcha.`);
      return;
    }
    setStream('error', 'Transmisión detenida');
    setText(noteEl, String(payload.error || 'No se pudieron transmitir los logs'));
  }

  /** Resume a stream that ended (container stopped/restarted) once it runs again. */
  function onTunnelStatus(tunnel) {
    if (!name || !tunnel || tunnel.name !== name || !streamEnded) return;
    if (tunnel.status === 'running') load();
  }

  function onSocketState(connected) {
    if (!name) return;
    // A new socket replays the last lines of the log: reload the history
    // (which also resets the dedupe window) instead of only re-subscribing.
    if (connected) load();
    else {
      setStream('warn', 'Reconectando…');
      setText(noteEl, 'Se perdió la conexión en tiempo real.');
    }
  }

  // --- controls ---
  pauseBtn.addEventListener('click', () => setPaused(!isPaused));
  autoBtn.addEventListener('click', () => setAutoscroll(!autoscroll));
  reloadBtn.addEventListener('click', load);
  linesSelect.addEventListener('change', load);
  filterInput.addEventListener('input', applyFilter);
  clearBtn.addEventListener('click', () => {
    lines = [];
    pending = [];
    view.replaceChildren();
    emptyHint();
    updateCount();
  });
  downloadBtn.addEventListener('click', () => {
    const blob = new Blob([lines.join('\n') + '\n'], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const a = h('a', { href: url, download: `${name || 'tunel'}-logs-${stamp}.log` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  // Disable autoscroll when the user scrolls up; re-enable at the bottom.
  view.addEventListener(
    'scroll',
    () => {
      const atBottom = view.scrollHeight - view.scrollTop - view.clientHeight < 24;
      if (atBottom !== autoscroll) setAutoscroll(atBottom);
    },
    { passive: true },
  );
  dialog.addEventListener('keydown', (e) => {
    if (e.key === '/' && document.activeElement !== filterInput && !(e.target instanceof window.HTMLInputElement)) {
      e.preventDefault();
      filterInput.focus();
    }
  });

  function open(tunnelName) {
    name = tunnelName;
    setText(nameEl, tunnelName);
    filterInput.value = '';
    filter = '';
    setPaused(false);
    setAutoscroll(true);
    setStream('stopped', 'Conectando');
    setText(noteEl, '');
    modal.open();
    load();
  }

  return { open, onLine, onError, onSocketState, onTunnelStatus, get current() { return name; } };
}
