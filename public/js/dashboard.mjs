/* global document, window, navigator, setInterval, clearInterval, setTimeout, requestAnimationFrame */
/**
 * Dashboard controller. Data: GET /api/system, GET /api/tunnels; live updates
 * via Socket.io `tunnels:update`. Polls every 30 s ONLY while the socket is
 * disconnected. Renders are debounced and patch cards in place.
 */
import { api } from './lib/api.mjs';
import { $, $$, debounce, h, icon, refs, setLoading, setText } from './lib/dom.mjs';
import { formatNumber, plural } from './lib/format.mjs';
import { initThemeToggle } from './lib/theme.mjs';
import { toast } from './lib/toast.mjs';
import { isHostname } from './lib/validate.mjs';
import { createCard, tickUptime, updateCard } from './tunnel-card.mjs';
import { createTunnelForm } from './tunnel-form.mjs';
import { createDeleteDialog } from './delete-dialog.mjs';
import { createLogsViewer } from './logs-viewer.mjs';

const FALLBACK_POLL_MS = 30_000;
const UPTIME_TICK_MS = 30_000;
const RENDER_DEBOUNCE_MS = 60;

const state = {
  tunnels: new Map(), // name -> Tunnel
  loaded: false,
  loadError: '',
  filter: 'all',
  query: '',
  busy: new Set(),
  system: null,
};

const el = {
  list: document.getElementById('tunnel-list'),
  empty: document.getElementById('empty-state'),
  noResults: document.getElementById('no-results'),
  error: document.getElementById('error-state'),
  summary: document.getElementById('list-summary'),
  search: document.getElementById('search'),
  filter: document.getElementById('status-filter'),
  refresh: document.getElementById('refresh-btn'),
  live: document.getElementById('live-indicator'),
  systemTunnel: document.getElementById('system-tunnel'),
};

const cards = new Map(); // name -> card
let socket = null;
let pollTimer = null;
let renderTimer = null;

initThemeToggle();

// ---------------------------------------------------------------- helpers

// Same predicates as the filter buttons, so KPIs and filter counts agree.
const isActive = (t) => t.status === 'running' || t.status === 'restarting';
const isStopped = (t) => t.status === 'stopped' || t.status === 'error';
const byName = (a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' });

function matchesFilter(t) {
  if (state.filter === 'running' && !isActive(t)) return false;
  if (state.filter === 'stopped' && !isStopped(t)) return false;
  if (state.filter === 'not_deployed' && t.status !== 'not_deployed') return false;
  if (!state.query) return true;
  const q = state.query;
  if (t.name.toLowerCase().includes(q)) return true;
  return (t.hostnames || []).some((x) => String(x).toLowerCase().includes(q)) || (t.ingress || []).some((r) => String(r.service || '').toLowerCase().includes(q));
}

function setTunnels(list) {
  if (!Array.isArray(list)) return;
  const next = new Map();
  for (const t of list) {
    if (t && typeof t.name === 'string' && !t.system) next.set(t.name, t);
  }
  state.tunnels = next;
  for (const t of next.values()) logsViewer.onTunnelStatus(t);
  state.loaded = true;
  state.loadError = '';
  scheduleRender();
}

function upsertTunnel(t) {
  if (!t || typeof t.name !== 'string') return;
  state.tunnels.set(t.name, t);
  logsViewer.onTunnelStatus(t);
  scheduleRender();
}

function scheduleRender() {
  if (renderTimer) return;
  renderTimer = setTimeout(() => {
    renderTimer = null;
    requestAnimationFrame(render);
  }, RENDER_DEBOUNCE_MS);
}

// ---------------------------------------------------------------- render

function renderKpis() {
  const all = Array.from(state.tunnels.values());
  const total = all.length;
  const counts = {
    total,
    running: all.filter(isActive).length,
    stopped: all.filter(isStopped).length,
    autostart: all.filter((t) => t.autoStart).length,
  };
  for (const [k, v] of Object.entries(counts)) {
    const valueEl = $(`[data-kpi="${k}"]`);
    if (valueEl) setText(valueEl, formatNumber(v));
    const bar = $(`[data-kpi-bar="${k}"]`);
    if (bar) bar.style.width = `${total ? Math.round((v / total) * 100) : 0}%`;
  }
  const seg = {
    all: total,
    running: all.filter(isActive).length,
    stopped: all.filter(isStopped).length,
    not_deployed: all.filter((t) => t.status === 'not_deployed').length,
  };
  for (const [k, v] of Object.entries(seg)) {
    const c = $(`[data-count="${k}"]`);
    if (c) setText(c, formatNumber(v));
  }
}

function render() {
  renderKpis();
  if (!state.loaded) {
    el.error.hidden = !state.loadError;
    if (state.loadError) {
      setText($('[data-ref="message"]', el.error), state.loadError);
      el.list.hidden = true;
    }
    return;
  }

  for (const sk of $$('[data-skeleton]', el.list)) sk.remove();
  el.list.removeAttribute('aria-busy');
  el.error.hidden = true;

  const visible = Array.from(state.tunnels.values()).filter(matchesFilter).sort(byName);
  const visibleNames = new Set(visible.map((t) => t.name));

  // Remove cards that are gone (deleted or filtered out).
  for (const [name, card] of cards) {
    if (!visibleNames.has(name)) {
      if (card.el.contains(document.activeElement)) el.search.focus({ preventScroll: true });
      card.el.remove();
      if (!state.tunnels.has(name)) cards.delete(name);
    }
  }

  // Insert / patch in order without moving nodes that are already in place.
  let cursor = el.list.firstElementChild;
  for (const t of visible) {
    let card = cards.get(t.name);
    if (!card) {
      card = createCard(t);
      cards.set(t.name, card);
    }
    updateCard(card, t, state.busy.has(t.name));
    if (card.el !== cursor) el.list.insertBefore(card.el, cursor);
    else cursor = cursor.nextElementSibling;
  }

  const total = state.tunnels.size;
  el.empty.hidden = total !== 0;
  el.noResults.hidden = total === 0 || visible.length !== 0;
  el.list.hidden = visible.length === 0;
  setText(el.summary, total === 0 ? 'No hay túneles' : `${plural(visible.length, 'túnel', 'túneles')} mostrados de ${formatNumber(total)}`);
}

function statusItem(key, value, tone, title) {
  const item = $(`[data-status="${key}"]`);
  if (!item) return;
  const v = $('[data-ref="value"]', item);
  v.replaceChildren(document.createTextNode(value));
  v.title = title || value;
  if (tone) item.dataset.tone = tone;
  else delete item.dataset.tone;
}

function renderSystem(sys) {
  state.system = sys;
  statusItem('cloudflared', sys.cloudflaredVersion ? String(sys.cloudflaredVersion) : 'No disponible', sys.cloudflaredVersion ? 'ok' : 'warn');
  statusItem('docker', sys.dockerOk ? 'Conectado' : 'No disponible', sys.dockerOk ? 'ok' : 'bad', sys.dockerOk ? 'Docker responde' : 'El panel no puede hablar con Docker');
  statusItem(
    'auth',
    sys.authenticated ? 'Autenticado' : 'Sin autenticar',
    sys.authenticated ? 'ok' : 'warn',
    sys.authenticated ? 'cert.pem presente' : 'Falta cert.pem: ejecuta cloudflared tunnel login en el servidor',
  );
  statusItem('image', sys.image ? String(sys.image) : '—', '');

  const st = sys.systemTunnel;
  if (!st || !st.name) {
    el.systemTunnel.hidden = true;
    return;
  }
  const r = refs(el.systemTunnel);
  setText(r.name, st.name);
  r.status.className = `badge badge--${st.running ? 'running' : 'stopped'}`;
  setText(r.status, st.running ? 'Activo' : 'Detenido');
  r.hosts.replaceChildren(
    ...(st.hostnames || []).map((host) =>
      h(
        'li',
        {},
        isHostname(host)
          ? h('a', { class: 'route__host', href: `https://${host}`, target: '_blank', rel: 'noopener noreferrer' }, icon('globe', 'icon--sm'), h('span', { text: host }))
          : h('span', { class: 'route__host', text: host }),
      ),
    ),
  );
  if (!st.hostnames || st.hostnames.length === 0) r.hosts.append(h('li', { class: 'muted', text: 'Sin hostnames' }));
  el.systemTunnel.hidden = false;
}

// ---------------------------------------------------------------- data

async function loadSystem() {
  try {
    renderSystem(await api('/api/system'));
  } catch (err) {
    for (const k of ['cloudflared', 'docker', 'auth', 'image']) statusItem(k, 'No disponible', 'warn', err.message);
  }
}

async function loadTunnels({ manual = false } = {}) {
  if (manual) setLoading(el.refresh, true);
  try {
    const data = await api('/api/tunnels');
    setTunnels(data.tunnels || []);
    if (manual) toast({ type: 'success', title: 'Lista actualizada', timeout: 2000 });
  } catch (err) {
    if (!state.loaded) {
      state.loadError = err.message;
      scheduleRender();
    } else if (manual) {
      toast({ type: 'error', title: 'No se pudo actualizar', message: err.message });
    }
  } finally {
    if (manual) setLoading(el.refresh, false);
  }
}

async function refreshTunnel(name) {
  try {
    const data = await api(`/api/tunnels/${encodeURIComponent(name)}`);
    if (data.tunnel) upsertTunnel(data.tunnel);
  } catch (err) {
    if (err.status === 404) {
      state.tunnels.delete(name);
      scheduleRender();
    }
  }
}

// ---------------------------------------------------------------- actions

const ACTION_TEXT = {
  start: { path: 'start', ok: 'Túnel iniciado', fail: 'No se pudo iniciar' },
  stop: { path: 'stop', ok: 'Túnel detenido', fail: 'No se pudo detener' },
  restart: { path: 'restart', ok: 'Túnel reiniciado', fail: 'No se pudo reiniciar' },
  deploy: { path: 'deploy', ok: 'Túnel desplegado', fail: 'No se pudo desplegar' },
};

function setBusy(name, busy) {
  if (busy) state.busy.add(name);
  else state.busy.delete(name);
  const card = cards.get(name);
  const t = state.tunnels.get(name);
  if (card && t) updateCard(card, t, busy);
}

/**
 * DNS notices from create / edit / delete responses:
 * - `dns[]` entries with `overwritten: true` (the user confirmed replacing a record)
 * - `pendingDns[]` hostnames to delete by hand in Cloudflare
 */
function showDnsNotices(data) {
  const dns = data && Array.isArray(data.dns) ? data.dns : [];
  for (const d of dns) {
    if (d && d.overwritten === true && typeof d.hostname === 'string') {
      toast({ type: 'warning', title: 'Registro DNS sobrescrito', message: `Se sobrescribió el registro DNS existente de ${d.hostname}`, timeout: 10000 });
    }
  }
  const pending = data && Array.isArray(data.pendingDns) ? data.pendingDns.filter((x) => typeof x === 'string' && x) : [];
  if (pending.length) {
    toast({
      type: 'warning',
      title: 'Borra los registros DNS en Cloudflare',
      message: `Pendientes: ${pending.join(', ')}`,
      timeout: 15000,
    });
  }
}

async function runAction(action, name) {
  const spec = ACTION_TEXT[action];
  setBusy(name, true);
  try {
    const data = await api(`/api/tunnels/${encodeURIComponent(name)}/${spec.path}`, { method: 'POST' });
    toast({ type: 'success', title: spec.ok, message: name });
    if (data.tunnel) upsertTunnel(data.tunnel);
  } catch (err) {
    toast({ type: 'error', title: `${spec.fail} ${name}`, message: err.message });
  } finally {
    setBusy(name, false);
    refreshTunnel(name);
  }
}

async function setAutostart(name, enabled, input) {
  setBusy(name, true);
  try {
    const data = await api(`/api/tunnels/${encodeURIComponent(name)}/autostart`, { method: 'POST', body: { enabled } });
    const t = (data && data.tunnel) || state.tunnels.get(name);
    if (t) upsertTunnel({ ...t, autoStart: enabled });
    const manuallyStopped = enabled && t && t.status === 'stopped';
    toast({
      type: manuallyStopped ? 'warning' : 'success',
      title: enabled ? 'Auto-arranque activado' : 'Auto-arranque desactivado',
      message: !enabled
        ? `${name} no arrancará al reiniciar el servidor.`
        : manuallyStopped
          ? `${name} está detenido manualmente: no arrancará al reiniciar el servidor hasta que lo inicies.`
          : `${name} arrancará con el servidor.`,
      timeout: manuallyStopped ? 10000 : undefined,
    });
  } catch (err) {
    input.checked = !enabled;
    toast({ type: 'error', title: `No se pudo cambiar el auto-arranque de ${name}`, message: err.message });
  } finally {
    setBusy(name, false);
    refreshTunnel(name);
  }
}

async function copyUuid(tunnel) {
  if (!tunnel.uuid) return;
  try {
    await navigator.clipboard.writeText(tunnel.uuid);
    toast({ type: 'success', title: 'UUID copiado', message: tunnel.uuid, timeout: 2500 });
  } catch {
    toast({ type: 'info', title: `UUID de ${tunnel.name}`, message: tunnel.uuid, timeout: 10000 });
  }
}

const tunnelForm = createTunnelForm({
  getNames: () => Array.from(state.tunnels.keys()),
  onSaved: (name, data, mode) => {
    const status = data && data.tunnel ? data.tunnel.status : '';
    const applied = status === 'running' || status === 'restarting';
    let message = `${name} está listo.`;
    if (mode !== 'create') {
      message = applied
        ? `${name} se reinició con la nueva configuración.`
        : `${name}: configuración guardada; se aplicará al iniciar el túnel.`;
    }
    toast({ type: 'success', title: mode === 'create' ? 'Túnel creado' : 'Rutas actualizadas', message });
    showDnsNotices(data);
    if (data && data.tunnel) upsertTunnel(data.tunnel);
    refreshTunnel(name);
    if (mode === 'create') loadSystem();
  },
});

const deleteDialog = createDeleteDialog({
  onDeleted: (name, data, hostnames) => {
    state.tunnels.delete(name);
    scheduleRender();
    toast({ type: 'success', title: 'Túnel eliminado', message: name });
    // Prefer the server's list; fall back to the hostnames shown in the card.
    const pendingDns = data && Array.isArray(data.pendingDns) ? data.pendingDns : hostnames;
    showDnsNotices({ pendingDns });
  },
});

const logsViewer = createLogsViewer({ getSocket: () => socket });

el.list.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-action]');
  if (!btn || btn.disabled || btn.type === 'checkbox') return;
  const cardEl = btn.closest('.tunnel-card');
  const name = cardEl && cardEl.dataset.name;
  const t = name && state.tunnels.get(name);
  if (!t) return;
  const action = btn.dataset.action;
  if (ACTION_TEXT[action]) runAction(action, name);
  else if (action === 'logs') logsViewer.open(name);
  else if (action === 'edit') tunnelForm.openEdit(t);
  else if (action === 'delete') deleteDialog.open(t);
  else if (action === 'copy-uuid') copyUuid(t);
});

el.list.addEventListener('change', (e) => {
  const input = e.target;
  if (!(input instanceof window.HTMLInputElement) || input.dataset.action !== 'autostart') return;
  const name = input.closest('.tunnel-card').dataset.name;
  if (state.tunnels.has(name)) setAutostart(name, input.checked, input);
});

// ---------------------------------------------------------------- toolbar

document.getElementById('create-btn').addEventListener('click', () => tunnelForm.openCreate());
for (const b of $$('[data-open-create]')) b.addEventListener('click', () => tunnelForm.openCreate());
el.refresh.addEventListener('click', () => {
  loadTunnels({ manual: true });
  loadSystem();
});
document.getElementById('retry-btn').addEventListener('click', () => {
  el.error.hidden = true;
  el.list.hidden = false;
  loadTunnels();
});

el.search.addEventListener(
  'input',
  debounce(() => {
    state.query = el.search.value.trim().toLowerCase();
    scheduleRender();
  }, 120),
);

el.filter.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-filter]');
  if (!btn) return;
  state.filter = btn.dataset.filter;
  for (const b of $$('[data-filter]', el.filter)) b.setAttribute('aria-pressed', String(b === btn));
  scheduleRender();
});

document.getElementById('clear-filters').addEventListener('click', () => {
  el.search.value = '';
  state.query = '';
  state.filter = 'all';
  for (const b of $$('[data-filter]', el.filter)) b.setAttribute('aria-pressed', String(b.dataset.filter === 'all'));
  scheduleRender();
  el.search.focus();
});

// "/" focuses search, "n" opens the create drawer (when not typing).
document.addEventListener('keydown', (e) => {
  if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
  const tag = document.activeElement && document.activeElement.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || document.querySelector('dialog[open]')) return;
  if (e.key === '/') {
    e.preventDefault();
    el.search.focus();
  } else if (e.key === 'n' || e.key === 'N') {
    e.preventDefault();
    tunnelForm.openCreate();
  }
});

const logoutBtn = document.getElementById('logout-btn');
logoutBtn.addEventListener('click', async () => {
  setLoading(logoutBtn, true);
  try {
    await api('/auth/logout', { method: 'POST' });
  } catch {
    /* the session is gone either way */
  }
  window.location.assign('/login');
});

// ---------------------------------------------------------------- live updates

function setLive(stateName) {
  const labels = {
    online: ['En vivo', 'Actualizaciones en tiempo real activas'],
    offline: ['Sin conexión', 'Sin conexión en tiempo real: se actualiza cada 30 s'],
    connecting: ['Conectando…', 'Conectando con el servidor'],
  };
  const [text, title] = labels[stateName];
  el.live.dataset.state = stateName;
  el.live.title = title;
  el.live.setAttribute('aria-label', title);
  setText($('.live__text', el.live), text);
}

function startFallbackPolling() {
  if (pollTimer) return;
  pollTimer = setInterval(() => {
    if (!document.hidden) loadTunnels();
  }, FALLBACK_POLL_MS);
}

function stopFallbackPolling() {
  clearInterval(pollTimer);
  pollTimer = null;
}

function connectSocket() {
  if (typeof window.io !== 'function') {
    setLive('offline');
    startFallbackPolling();
    return;
  }
  socket = window.io({ withCredentials: true });
  let everConnected = false;

  socket.on('connect', () => {
    setLive('online');
    stopFallbackPolling();
    if (everConnected) {
      loadTunnels(); // resync after a reconnect
      loadSystem();
    }
    everConnected = true;
    logsViewer.onSocketState(true);
  });
  socket.on('disconnect', (reason) => {
    setLive('offline');
    startFallbackPolling();
    logsViewer.onSocketState(false);
    if (reason === 'io server disconnect') socket.connect();
  });
  socket.on('connect_error', (err) => {
    if (err && (err.message === 'No autorizado' || (err.data && err.data.code === 'UNAUTHENTICATED'))) {
      window.location.assign('/login');
      return;
    }
    setLive('offline');
    startFallbackPolling();
  });
  socket.on('tunnels:update', (payload) => {
    if (payload && Array.isArray(payload.tunnels)) setTunnels(payload.tunnels);
  });
  socket.on('logs:line', (p) => logsViewer.onLine(p));
  socket.on('logs:error', (p) => logsViewer.onError(p));
}

// Slow ticker for uptime text only (no network).
setInterval(() => {
  if (document.hidden) return;
  for (const card of cards.values()) tickUptime(card);
}, UPTIME_TICK_MS);

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && (!socket || !socket.connected)) loadTunnels();
});

// ---------------------------------------------------------------- boot

setLive('connecting');
loadSystem();
loadTunnels();
connectSocket();
