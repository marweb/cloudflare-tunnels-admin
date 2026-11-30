/** Formatting helpers (Spanish). */

const nf = new Intl.NumberFormat('es');

export const formatNumber = (n) => (typeof n === 'number' && Number.isFinite(n) ? nf.format(n) : '—');

/** "3 d 4 h", "5 h 12 min", "8 min", "40 s". */
export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const hr = Math.floor((s % 86400) / 3600);
  const min = Math.floor((s % 3600) / 60);
  if (d > 0) return hr ? `${d} d ${hr} h` : `${d} d`;
  if (hr > 0) return min ? `${hr} h ${min} min` : `${hr} h`;
  if (min > 0) return `${min} min`;
  return `${s} s`;
}

/** Uptime from an ISO date; '—' when unknown or not running. */
export function uptime(startedAt, now = Date.now()) {
  if (!startedAt) return '—';
  const t = Date.parse(startedAt);
  if (!Number.isFinite(t) || t <= 0) return '—';
  return formatDuration(now - t);
}

export function formatDateTime(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  return new Date(t).toLocaleString('es');
}

export const shortUuid = (u) => (typeof u === 'string' && u.length > 13 ? `${u.slice(0, 8)}…${u.slice(-4)}` : u || '');

export const STATUS_LABELS = {
  running: 'Activo',
  stopped: 'Detenido',
  restarting: 'Reiniciando',
  not_deployed: 'Sin desplegar',
  error: 'Error',
};

export const plural = (n, one, many) => `${formatNumber(n)} ${n === 1 ? one : many}`;
