/**
 * Client-side mirror of src/lib/validation.js (same regexes and rules) so the
 * forms can give instant feedback. The server remains the source of truth.
 */

const TUNNEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;
const LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const IPV6_RE = /^\[[0-9A-Fa-f:.]{2,45}\]$/;
const URL_PATH_RE = /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*$/;
const UNIX_PATH_RE = /^\/[A-Za-z0-9._/-]{1,255}$/;
export const MAX_INGRESS_RULES = 50;

const isString = (v) => typeof v === 'string';

export const isTunnelName = (v) => isString(v) && TUNNEL_NAME_RE.test(v);

export function isHostname(v) {
  if (!isString(v) || v.length === 0 || v.length > 253) return false;
  const labels = v.split('.');
  if (labels.length < 2) return false;
  if (!labels.every((l) => LABEL_RE.test(l))) return false;
  return !/^[0-9]+$/.test(labels[labels.length - 1]);
}

function isServiceHost(v) {
  if (!isString(v) || v.length === 0 || v.length > 253) return false;
  if (IPV6_RE.test(v)) return true;
  return v.split('.').every((l) => LABEL_RE.test(l));
}

function isPort(v) {
  const n = typeof v === 'string' && /^[0-9]{1,5}$/.test(v) ? Number(v) : v;
  return Number.isInteger(n) && n >= 1 && n <= 65535;
}

function splitHostPort(authority) {
  const m = /^(\[[^\]]+\]|[^:/[\]]+)(?::([0-9]{1,5}))?$/.exec(authority);
  if (!m) return null;
  return { host: m[1], port: m[2] };
}

export function isService(v) {
  if (!isString(v) || v.length === 0 || v.length > 512) return false;
  let m = /^http_status:([0-9]{3})$/.exec(v);
  if (m) {
    const code = Number(m[1]);
    return code >= 100 && code <= 599;
  }
  m = /^unix:(.+)$/.exec(v);
  if (m) return UNIX_PATH_RE.test(m[1]) && !m[1].split('/').includes('..');
  m = /^(https?):\/\/([^/?#\s]+)(\/[^?#\s]*)?$/.exec(v);
  if (m) {
    const hp = splitHostPort(m[2]);
    if (!hp || !isServiceHost(hp.host)) return false;
    if (hp.port !== undefined && !isPort(hp.port)) return false;
    if (m[3] !== undefined && !URL_PATH_RE.test(m[3])) return false;
    return true;
  }
  m = /^(tcp|ssh):\/\/([^/?#\s]+)$/.exec(v);
  if (m) {
    const hp = splitHostPort(m[2]);
    return Boolean(hp && isServiceHost(hp.host) && hp.port !== undefined && isPort(hp.port));
  }
  return false;
}

export const normalizeHostname = (v) => String(v || '').trim().toLowerCase();

/** "3000" -> "http://localhost:3000"; otherwise trimmed. */
export function normalizeService(v) {
  const s = String(v || '').trim();
  if (/^[0-9]{1,5}$/.test(s) && isPort(s)) return `http://localhost:${s}`;
  return s;
}

/** Spanish message for a tunnel name, or '' when valid. */
export function tunnelNameError(name, existingNames = []) {
  const v = String(name || '').trim();
  if (!v) return 'El nombre es obligatorio';
  if (!isTunnelName(v)) return 'Usa letras, números, guiones o guiones bajos (máximo 63, empezando por letra o número)';
  const lower = v.toLowerCase();
  if (existingNames.some((n) => String(n).toLowerCase() === lower)) return 'Ya existe un túnel con ese nombre';
  return '';
}

/**
 * Validate ingress rows. Returns per-row errors (empty strings when valid)
 * plus the normalized list.
 * @param {Array<{hostname: string, service: string}>} rows
 */
export function validateRules(rows) {
  const seen = new Map();
  const errors = rows.map(() => ({ hostname: '', service: '' }));
  const value = [];
  rows.forEach((r, i) => {
    const hostname = normalizeHostname(r.hostname);
    const service = normalizeService(r.service);
    if (!hostname) errors[i].hostname = 'El hostname es obligatorio';
    else if (!isHostname(hostname)) errors[i].hostname = 'No es un dominio válido (ej. app.midominio.com)';
    else if (seen.has(hostname)) errors[i].hostname = `Repetido en la ruta ${seen.get(hostname) + 1}`;
    else seen.set(hostname, i);
    if (!service) errors[i].service = 'El servicio es obligatorio';
    else if (!isService(service)) errors[i].service = 'Usa http://host:puerto, https://, tcp://, ssh://, unix:/ruta o http_status:NNN';
    value.push({ hostname, service });
  });
  let general = '';
  if (rows.length < 1) general = 'Debe haber al menos una ruta';
  else if (rows.length > MAX_INGRESS_RULES) general = `No se permiten más de ${MAX_INGRESS_RULES} rutas`;
  const ok = !general && errors.every((e) => !e.hostname && !e.service);
  return { ok, errors, value, general };
}
