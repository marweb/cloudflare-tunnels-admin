'use strict';

/**
 * Pure validators. Everything that reaches a file path, a Docker call or a
 * cloudflared argument MUST pass through here first.
 * All regexes are anchored and use no `m` flag, so embedded newlines fail.
 */

const path = require('node:path');
const { AppError } = require('../middleware/errors');

const TUNNEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;
const LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IPV6_RE = /^\[[0-9A-Fa-f:.]{2,45}\]$/;
const URL_PATH_RE = /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*$/;
const UNIX_PATH_RE = /^\/[A-Za-z0-9._/-]{1,255}$/;
const MAX_INGRESS_RULES = 50;
const MAX_LOG_LINES = 2000;
const DEFAULT_LOG_LINES = 200;

const isString = (v) => typeof v === 'string';

/** Tunnel name as used in Cloudflare, file names and container labels. */
function isTunnelName(v) {
  return isString(v) && TUNNEL_NAME_RE.test(v);
}

function isUuid(v) {
  return isString(v) && UUID_RE.test(v);
}

/** FQDN: at least one dot, labels 1-63 chars, total <= 253. Case-insensitive. */
function isHostname(v) {
  if (!isString(v) || v.length === 0 || v.length > 253) return false;
  const labels = v.split('.');
  if (labels.length < 2) return false;
  if (!labels.every((l) => LABEL_RE.test(l))) return false;
  // The TLD must not be purely numeric (rules out bare IPv4 addresses).
  return !/^[0-9]+$/.test(labels[labels.length - 1]);
}

/** Host part of a service URL: hostname with or without dots (localhost, container names), IPv4, [IPv6]. */
function isServiceHost(v) {
  if (!isString(v) || v.length === 0 || v.length > 253) return false;
  if (IPV6_RE.test(v)) return true;
  return v.split('.').every((l) => LABEL_RE.test(l));
}

function isPort(v) {
  const n = typeof v === 'string' && /^[0-9]{1,5}$/.test(v) ? Number(v) : v;
  return Number.isInteger(n) && n >= 1 && n <= 65535;
}

/** Split "host[:port]" (IPv6 in brackets). Returns null if malformed. */
function splitHostPort(authority) {
  const m = /^(\[[^\]]+\]|[^:/[\]]+)(?::([0-9]{1,5}))?$/.exec(authority);
  if (!m) return null;
  return { host: m[1], port: m[2] };
}

/**
 * Ingress service:
 *   http(s)://host[:port][/path] | tcp://host:port | ssh://host:port | unix:/path | http_status:NNN
 */
function isService(v) {
  if (!isString(v) || v.length === 0 || v.length > 512) return false;

  let m = /^http_status:([0-9]{3})$/.exec(v);
  if (m) {
    const code = Number(m[1]);
    return code >= 100 && code <= 599;
  }

  m = /^unix:(.+)$/.exec(v);
  if (m) {
    const p = m[1];
    return UNIX_PATH_RE.test(p) && !p.split('/').includes('..');
  }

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

/**
 * Validate and normalize an ingress list (without the trailing catch-all).
 * Hostnames are trimmed and lower-cased; uniqueness is case-insensitive.
 * @param {unknown} ingress
 * @returns {{ok: true, value: Array<{hostname: string, service: string}>} | {ok: false, error: string}}
 */
function validateIngress(ingress) {
  if (!Array.isArray(ingress)) {
    return { ok: false, error: 'Las reglas de ingress deben ser una lista' };
  }
  if (ingress.length < 1) {
    return { ok: false, error: 'Debe haber al menos una regla de ingress' };
  }
  if (ingress.length > MAX_INGRESS_RULES) {
    return { ok: false, error: `No se permiten más de ${MAX_INGRESS_RULES} reglas de ingress` };
  }
  const seen = new Set();
  const value = [];
  for (let i = 0; i < ingress.length; i++) {
    const rule = ingress[i];
    const n = i + 1;
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
      return { ok: false, error: `La regla ${n} no es válida` };
    }
    const hostname = isString(rule.hostname) ? rule.hostname.trim().toLowerCase() : rule.hostname;
    const service = isString(rule.service) ? rule.service.trim() : rule.service;
    if (!isHostname(hostname)) {
      return { ok: false, error: `Regla ${n}: el hostname no es un dominio válido` };
    }
    if (!isService(service)) {
      return {
        ok: false,
        error: `Regla ${n}: el servicio no es válido (usa http://host:puerto, https://, tcp://, ssh://, unix:/ruta o http_status:NNN)`,
      };
    }
    if (seen.has(hostname)) {
      return { ok: false, error: `Regla ${n}: el hostname ${hostname} está repetido` };
    }
    seen.add(hostname);
    value.push({ hostname, service });
  }
  return { ok: true, value };
}

/** Throw a 400 AppError unless `name` is a valid tunnel name. Returns the name. */
function assertTunnelName(name) {
  if (!isTunnelName(name)) {
    throw new AppError(
      'Nombre de túnel no válido: usa letras, números, guiones o guiones bajos (máximo 63, empezando por letra o número)',
      { status: 400, code: 'INVALID_TUNNEL_NAME' },
    );
  }
  return name;
}

/** Throw a 400 AppError unless the ingress is valid. Returns the normalized list. */
function assertIngress(ingress) {
  const r = validateIngress(ingress);
  if (!r.ok) throw new AppError(r.error, { status: 400, code: 'INVALID_INGRESS' });
  return r.value;
}

/**
 * Build `<configDir>/<name>.yml` AFTER validating the name, and verify the
 * result is still directly inside configDir.
 * @param {string} configDir absolute directory
 * @param {string} name tunnel name
 * @param {string} [ext='.yml']
 */
function safeConfigPath(configDir, name, ext = '.yml') {
  assertTunnelName(name);
  const base = path.resolve(configDir);
  const full = path.resolve(path.join(base, name + ext));
  if (path.dirname(full) !== base) {
    throw new AppError('Ruta de configuración no válida', { status: 400, code: 'INVALID_PATH' });
  }
  return full;
}

/** Docker container name for a tunnel: `cftunnel-<name lower-cased>`. */
function tunnelContainerName(name) {
  assertTunnelName(name);
  return `cftunnel-${name.toLowerCase()}`;
}

/** Parse `?lines=` for the logs endpoint: integer 1..2000, default 200. */
function parseLogLines(v) {
  if (v === undefined || v === null || v === '') return DEFAULT_LOG_LINES;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) return DEFAULT_LOG_LINES;
  return Math.min(n, MAX_LOG_LINES);
}

module.exports = {
  isTunnelName,
  isUuid,
  isHostname,
  isServiceHost,
  isService,
  isPort,
  validateIngress,
  assertTunnelName,
  assertIngress,
  safeConfigPath,
  tunnelContainerName,
  parseLogLines,
  MAX_INGRESS_RULES,
  MAX_LOG_LINES,
  DEFAULT_LOG_LINES,
};
