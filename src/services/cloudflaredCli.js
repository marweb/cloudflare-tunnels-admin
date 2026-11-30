'use strict';

/**
 * Wrapper around the `cloudflared` binary.
 *
 * Rules:
 *  - Only `runFile(config.cloudflaredBin, [...args])` from lib/exec.js (no shell).
 *  - Every name/hostname/uuid is validated with lib/validation.js before it
 *    becomes an argument.
 *  - The origin certificate is passed through `TUNNEL_ORIGIN_CERT`
 *    (<credentialsDir>/cert.pem) in a minimal child environment, so panel
 *    secrets never reach the child process.
 *  - Errors become AppError with a Spanish message. Raw stderr is never sent
 *    as-is: only a sanitized one-line reason (paths and long tokens removed).
 *
 * @typedef {{id: string, name: string, createdAt: string|null, connections: Array<object>}} CfTunnel
 *
 * @typedef {object} CloudflaredCli
 * @property {() => Promise<string|null>} version
 * @property {() => Promise<boolean>} isAuthenticated  cert.pem exists (no network call)
 * @property {(opts?: {fresh?: boolean}) => Promise<CfTunnel[]>} listTunnels  cached 15 s
 * @property {(uuid: string) => Promise<CfTunnel|null>} tunnelInfo  cached 15 s; null if unknown
 * @property {(uuid: string|null) => number|null} connectionCount  from the cached list, sync
 * @property {(name: string) => Promise<{uuid: string, credentialsFile: string}>} createTunnel
 * @property {(nameOrUuid: string, hostname: string, opts?: {overwrite?: boolean}) => Promise<{hostname: string, created: boolean, overwritten: boolean}>} routeDns
 * @property {(nameOrUuid: string) => Promise<{deleted: boolean}>} deleteTunnel
 * @property {(uuid: string) => Promise<boolean>} hasCredentials
 * @property {(uuid: string) => Promise<void>} removeCredentials
 * @property {() => void} invalidate
 */

const path = require('node:path');
const crypto = require('node:crypto');
const nodeFs = require('node:fs/promises');
const { runFile: defaultRunFile } = require('../lib/exec');
const { AppError } = require('../middleware/errors');
const { assertTunnelName, isTunnelName, isUuid, isHostname } = require('../lib/validation');

const LIST_CACHE_MS = 15_000;
const TIMEOUTS = Object.freeze({ version: 10_000, list: 30_000, info: 30_000, create: 60_000, route: 60_000, del: 60_000 });

/** Strip absolute paths, long tokens and control chars from a CLI message. */
function sanitizeReason(text) {
  if (typeof text !== 'string') return '';
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    // Drop the timestamp/level prefix cloudflared adds: "2026-11-30T... ERR ..."
    .map((l) => l.replace(/^\d{4}-\d{2}-\d{2}T\S+\s+(?:ERR|INF|WRN|DBG)\s+/, ''));
  const pick =
    [...lines].reverse().find((l) => /error|failed|fail|already|not found|code:/i.test(l)) || lines[lines.length - 1] || '';
  return pick
    .replace(/(?:\/[^\s/:"']+)+\/?/g, '<ruta>')
    .replace(/[A-Za-z0-9+/_=-]{40,}/g, '<oculto>')
    .replace(/[^\x20-\x7E\u00A0-\u00FF]/g, '')
    .slice(0, 240);
}

/** Parse the first JSON value (object or array) found in stdout. */
function parseJsonOutput(stdout) {
  const text = String(stdout || '').trim();
  const start = text.search(/[[{]/);
  if (start === -1) throw new Error('no JSON in output');
  return JSON.parse(text.slice(start));
}

function normalizeTunnel(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = raw.id || raw.ID;
  if (!isUuid(id)) return null;
  let connections = [];
  if (Array.isArray(raw.connections)) connections = raw.connections;
  else if (Array.isArray(raw.conns)) {
    // `tunnel info` shape: connectors, each with edge connections.
    connections = raw.conns.flatMap((c) => (Array.isArray(c && c.edges) ? c.edges : [c]));
  }
  return {
    id: id.toLowerCase(),
    name: typeof raw.name === 'string' ? raw.name : '',
    createdAt: raw.created_at || raw.createdAt || null,
    connections,
  };
}

/**
 * @param {object} deps
 * @param {import('../config').Config} deps.config
 * @param {ReturnType<import('../lib/logger').createLogger>} deps.logger
 * @param {typeof import('../lib/exec').runFile} [deps.runFile] injectable for tests
 * @param {typeof import('node:fs/promises')} [deps.fs] injectable for tests
 * @param {() => number} [deps.now]
 * @returns {CloudflaredCli}
 */
function createCloudflaredCli(deps) {
  const { config, logger } = deps;
  const runFile = deps.runFile || defaultRunFile;
  const fs = deps.fs || nodeFs;
  const now = deps.now || Date.now;
  const bin = config.cloudflaredBin;
  const credentialsDir = config.credentialsDir;
  const certPath = path.join(credentialsDir, 'cert.pem');

  const childEnv = () => ({
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: process.env.HOME || '/tmp',
    TUNNEL_ORIGIN_CERT: certPath,
    NO_AUTOUPDATE: 'true',
    // Go's TLS stack needs the system CA bundle (installed in the image).
    SSL_CERT_FILE: process.env.SSL_CERT_FILE || '/etc/ssl/certs/ca-certificates.crt',
  });

  const run = (args, timeout) => runFile(bin, args, { timeout, env: childEnv() });

  /** Translate an ExecError into a Spanish AppError. */
  function toAppError(err, action) {
    if (err instanceof AppError) return err;
    const raw = `${(err && err.stderr) || ''}\n${(err && err.stdout) || ''}`;
    const reason = sanitizeReason(raw) || sanitizeReason(err && err.message);
    logger.warn(`cloudflared falló: ${action}`, { reason, exitCode: err && err.exitCode });
    if (err && err.cause && err.cause.code === 'ENOENT') {
      return new AppError('No se encontró el binario cloudflared en el panel', { status: 500, code: 'CLOUDFLARED_MISSING' });
    }
    if (err && err.timedOut) {
      return new AppError(`Cloudflare no respondió a tiempo (${action})`, { status: 504, code: 'CLOUDFLARE_TIMEOUT' });
    }
    if (/origin ?cert|cert\.pem|cloudflared (tunnel )?login/i.test(raw)) {
      return new AppError('El panel no tiene sesión en Cloudflare (falta cert.pem). Ejecuta "cloudflared tunnel login".', {
        status: 412,
        code: 'NOT_AUTHENTICATED',
      });
    }
    const detail = reason ? `: ${reason}` : '';
    return new AppError(`Cloudflare rechazó la operación (${action})${detail}`, {
      status: 502,
      code: 'CLOUDFLARE_ERROR',
    });
  }

  // --- version (memoized) ---------------------------------------------
  let versionPromise = null;
  async function version() {
    if (!versionPromise) {
      versionPromise = run(['--version'], TIMEOUTS.version)
        .then(({ stdout }) => {
          const m = /version\s+([0-9][0-9A-Za-z.+-]*)/.exec(stdout);
          return m ? m[1] : null;
        })
        .catch(() => {
          versionPromise = null; // retry next time
          return null;
        });
    }
    return versionPromise;
  }

  async function isAuthenticated() {
    try {
      const st = await fs.stat(certPath);
      return st.isFile();
    } catch {
      return false;
    }
  }

  // --- list / info (cached) --------------------------------------------
  let listCache = null; // {at, value}
  let listInflight = null;
  const infoCache = new Map(); // uuid -> {at, value}

  function invalidate() {
    listCache = null;
    infoCache.clear();
  }

  async function listTunnels(opts = {}) {
    if (!opts.fresh && listCache && now() - listCache.at < LIST_CACHE_MS) return listCache.value;
    if (listInflight) return listInflight;
    listInflight = (async () => {
      try {
        const { stdout } = await run(['tunnel', 'list', '--output', 'json'], TIMEOUTS.list);
        const parsed = parseJsonOutput(stdout);
        const value = (Array.isArray(parsed) ? parsed : []).map(normalizeTunnel).filter(Boolean);
        listCache = { at: now(), value };
        return value;
      } catch (err) {
        if (err instanceof SyntaxError || (err && err.message === 'no JSON in output')) {
          throw new AppError('Respuesta inesperada de cloudflared al listar túneles', { status: 502, code: 'CLOUDFLARE_ERROR' });
        }
        throw toAppError(err, 'listar túneles');
      } finally {
        listInflight = null;
      }
    })();
    return listInflight;
  }

  /** Connection count from the cached list without triggering a call. */
  function connectionCount(uuid) {
    if (!uuid || !listCache) return null;
    const t = listCache.value.find((x) => x.id === String(uuid).toLowerCase());
    return t ? t.connections.length : 0;
  }

  async function tunnelInfo(uuid) {
    if (!isUuid(uuid)) throw new AppError('Identificador de túnel no válido', { status: 400, code: 'INVALID_UUID' });
    const key = uuid.toLowerCase();
    const hit = infoCache.get(key);
    if (hit && now() - hit.at < LIST_CACHE_MS) return hit.value;
    let value;
    try {
      const { stdout } = await run(['tunnel', 'info', '--output', 'json', key], TIMEOUTS.info);
      value = normalizeTunnel(parseJsonOutput(stdout));
    } catch (err) {
      const raw = `${(err && err.stderr) || ''}`;
      if (/not found|no tunnel|does not exist/i.test(raw)) value = null;
      else if (err instanceof SyntaxError) value = null;
      else throw toAppError(err, 'consultar túnel');
    }
    infoCache.set(key, { at: now(), value });
    return value;
  }

  // --- create ------------------------------------------------------------
  async function createTunnel(name) {
    assertTunnelName(name);
    // Write credentials to a temporary name, then rename to <uuid>.json.
    const tmpCreds = path.join(credentialsDir, `.nuevo-${crypto.randomBytes(8).toString('hex')}.json`);
    let uuid;
    try {
      const { stdout } = await run(
        ['tunnel', 'create', '--output', 'json', '--credentials-file', tmpCreds, name],
        TIMEOUTS.create,
      );
      const created = normalizeTunnel(parseJsonOutput(stdout));
      if (!created) throw new SyntaxError('missing id');
      uuid = created.id;
    } catch (err) {
      await fs.rm(tmpCreds, { force: true }).catch(() => {});
      const raw = `${(err && err.stderr) || ''}`;
      if (/already exists/i.test(raw)) {
        throw new AppError(`Ya existe un túnel llamado "${name}" en Cloudflare`, { status: 409, code: 'TUNNEL_EXISTS' });
      }
      if (err instanceof SyntaxError) {
        throw new AppError('Respuesta inesperada de cloudflared al crear el túnel', { status: 502, code: 'CLOUDFLARE_ERROR' });
      }
      throw toAppError(err, 'crear túnel');
    }
    const credentialsFile = path.join(credentialsDir, `${uuid}.json`);
    try {
      await fs.rename(tmpCreds, credentialsFile);
      await fs.chmod(credentialsFile, 0o600).catch(() => {});
    } catch (err) {
      logger.error('No se pudieron guardar las credenciales del túnel', { error: err.message });
      // Do not leave an orphan tunnel without credentials in Cloudflare.
      await run(['tunnel', 'delete', '-f', uuid], TIMEOUTS.del).catch(() => {});
      await fs.rm(tmpCreds, { force: true }).catch(() => {});
      throw new AppError('No se pudieron guardar las credenciales del túnel en el panel', {
        status: 500,
        code: 'CREDENTIALS_WRITE_FAILED',
      });
    }
    invalidate();
    logger.info('Túnel creado en Cloudflare', { name, uuid });
    return { uuid, credentialsFile };
  }

  // --- DNS ---------------------------------------------------------------
  function assertTarget(nameOrUuid) {
    if (!isUuid(nameOrUuid) && !isTunnelName(nameOrUuid)) {
      throw new AppError('Identificador de túnel no válido', { status: 400, code: 'INVALID_UUID' });
    }
  }

  /**
   * Route a hostname to the tunnel. When another DNS record already exists for
   * the hostname it is NOT replaced unless `opts.overwrite` is true (the user
   * confirmed it): otherwise a 409 DNS_RECORD_EXISTS is thrown.
   */
  async function routeDns(nameOrUuid, hostname, opts = {}) {
    assertTarget(nameOrUuid);
    if (!isHostname(hostname)) {
      throw new AppError('El hostname no es un dominio válido', { status: 400, code: 'INVALID_INGRESS' });
    }
    const host = hostname.toLowerCase();
    const overwrite = opts.overwrite === true;
    const attempt = (withOverwrite) =>
      run(['tunnel', 'route', 'dns', ...(withOverwrite ? ['--overwrite-dns'] : []), nameOrUuid, host], TIMEOUTS.route);

    let out;
    try {
      out = await attempt(false);
    } catch (err) {
      const raw = `${(err && err.stderr) || ''}\n${(err && err.stdout) || ''}`;
      // A record exists but does not point to this tunnel.
      if (/already exists|record with that host/i.test(raw) && !/route to your tunnel|already configured/i.test(raw)) {
        if (!overwrite) {
          throw new AppError(
            `Ya existe un registro DNS para ${host} que apunta a otro destino; no se sobrescribió`,
            { status: 409, code: 'DNS_RECORD_EXISTS', details: { hostname: host } },
          );
        }
        try {
          await attempt(true);
          logger.warn('Registro DNS existente sobrescrito (confirmado por el usuario)', { hostname: host });
          return { hostname: host, created: true, overwritten: true };
        } catch (err2) {
          throw dnsError(err2, host);
        }
      }
      throw dnsError(err, host);
    }
    const text = `${out.stdout || ''}\n${out.stderr || ''}`;
    const already = /already configured to route|already routed/i.test(text);
    return { hostname: host, created: !already, overwritten: false };
  }

  function dnsError(err, host) {
    const base = toAppError(err, `ruta DNS ${host}`);
    if (base.code === 'CLOUDFLARE_ERROR') {
      const raw = `${(err && err.stderr) || ''}`;
      const reason = sanitizeReason(raw);
      let msg = `No se pudo crear la ruta DNS para ${host}`;
      if (/zone|could not find|not found/i.test(raw)) msg += ': el dominio no pertenece a la cuenta de Cloudflare autenticada';
      else if (reason) msg += `: ${reason}`;
      return new AppError(msg, { status: 502, code: 'DNS_ROUTE_FAILED', details: { hostname: host } });
    }
    return base;
  }

  // --- delete ------------------------------------------------------------
  async function deleteTunnel(nameOrUuid) {
    assertTarget(nameOrUuid);
    try {
      await run(['tunnel', 'delete', '-f', nameOrUuid], TIMEOUTS.del);
    } catch (err) {
      const raw = `${(err && err.stderr) || ''}`;
      if (/not found|does not exist|no tunnel/i.test(raw)) {
        invalidate();
        return { deleted: false };
      }
      throw toAppError(err, 'eliminar túnel');
    }
    invalidate();
    logger.info('Túnel eliminado en Cloudflare', { tunnel: nameOrUuid });
    return { deleted: true };
  }

  function credsPath(uuid) {
    if (!isUuid(uuid)) throw new AppError('Identificador de túnel no válido', { status: 400, code: 'INVALID_UUID' });
    const full = path.join(credentialsDir, `${uuid.toLowerCase()}.json`);
    if (path.dirname(full) !== path.resolve(credentialsDir)) {
      throw new AppError('Ruta de credenciales no válida', { status: 400, code: 'INVALID_PATH' });
    }
    return full;
  }

  async function hasCredentials(uuid) {
    try {
      const st = await fs.stat(credsPath(uuid));
      return st.isFile();
    } catch (err) {
      if (err instanceof AppError) throw err;
      return false;
    }
  }

  async function removeCredentials(uuid) {
    await fs.rm(credsPath(uuid), { force: true });
  }

  return {
    version,
    isAuthenticated,
    listTunnels,
    tunnelInfo,
    connectionCount,
    createTunnel,
    routeDns,
    deleteTunnel,
    hasCredentials,
    removeCredentials,
    invalidate,
  };
}

module.exports = { createCloudflaredCli, sanitizeReason, parseJsonOutput, normalizeTunnel, LIST_CACHE_MS };
