'use strict';

/**
 * Orchestrates cloudflared CLI + YAML files + containers. Single source of
 * truth for the API routes and the socket.
 *
 * - Listing merges YAMLs, managed containers and (cached) Cloudflare data in
 *   parallel; the merged list is cached 3 s and invalidated on every mutation.
 * - Mutations on the same tunnel are serialized with a per-tunnel mutex
 *   (key = lower-cased name, because container names are lower-cased).
 * - Errors are AppError with Spanish messages and stable codes.
 *
 * @typedef {import('./tunnelConfig').IngressRule} IngressRule
 *
 * @typedef {object} Tunnel  (API shape, docs/ARCHITECTURE.md)
 * @property {string} name
 * @property {string|null} uuid
 * @property {IngressRule[]} ingress
 * @property {string[]} hostnames
 * @property {'running'|'stopped'|'restarting'|'not_deployed'|'error'} status
 * @property {boolean} autoStart
 * @property {string|null} containerId
 * @property {string|null} startedAt
 * @property {number} restartCount
 * @property {number|null} connections
 * @property {false} system
 */

const { AppError } = require('../middleware/errors');
const { assertTunnelName, assertIngress } = require('../lib/validation');

const LIST_CACHE_MS = 3_000;
const CHANGE_DEBOUNCE_MS = 500;
const CF_SOFT_TIMEOUT_MS = 4_000;
const LOG_STREAM_TAIL = 100;

/** `overwriteDns` is optional and must be a boolean (only sent after the user confirmed). */
function assertOverwriteFlag(v) {
  if (v === undefined) return false;
  if (typeof v !== 'boolean') {
    throw new AppError('overwriteDns debe ser verdadero o falso', { status: 400, code: 'VALIDATION_ERROR' });
  }
  return v;
}

/** Resolve with the promise's value, or `fallback` after `ms` (promise keeps running). */
function softTimeout(promise, ms, fallback) {
  let timer;
  return Promise.race([
    promise.catch(() => fallback),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallback), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * @param {object} deps
 * @param {import('../config').Config} deps.config
 * @param {ReturnType<import('../lib/logger').createLogger>} deps.logger
 * @param {import('./cloudflaredCli').CloudflaredCli} deps.cli
 * @param {import('./dockerRuntime').DockerRuntime} deps.docker
 * @param {import('./tunnelConfig').TunnelConfigStore} deps.tunnelConfig
 * @param {{listCacheMs?: number, debounceMs?: number, cfTimeoutMs?: number}} [deps.timing]
 */
function createTunnelService(deps) {
  const { config, logger, cli, docker, tunnelConfig } = deps;
  const timing = deps.timing || {};
  const listCacheMs = timing.listCacheMs ?? LIST_CACHE_MS;
  const debounceMs = timing.debounceMs ?? CHANGE_DEBOUNCE_MS;
  const cfTimeoutMs = timing.cfTimeoutMs ?? CF_SOFT_TIMEOUT_MS;

  // --- per-tunnel mutex --------------------------------------------------
  const locks = new Map();
  function withLock(name, fn) {
    const key = name.toLowerCase();
    const prev = locks.get(key) || Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => {});
    locks.set(key, tail);
    tail.then(() => {
      if (locks.get(key) === tail) locks.delete(key);
    });
    return run;
  }

  // --- cache ---------------------------------------------------------------
  // `gen` is bumped on every invalidation: a list computed before a mutation
  // must neither be reused nor cached afterwards.
  let gen = 0;
  let listCache = null; // {at, value}
  let listInflight = null; // {gen, promise}
  function invalidate() {
    gen += 1;
    listCache = null;
  }

  /** Cloudflare tunnels by uuid; never throws, never blocks more than cfTimeoutMs. */
  async function cloudflareIndex() {
    const list = await softTimeout(cli.listTunnels(), cfTimeoutMs, null);
    if (!list) return null;
    return new Map(list.map((t) => [t.id, t]));
  }

  function buildTunnel(name, file, container, cfIndex, fileError) {
    const uuid = file ? file.uuid : null;
    let connections = null;
    if (uuid && cfIndex) connections = cfIndex.has(uuid) ? cfIndex.get(uuid).connections.length : 0;
    const ingress = file ? file.ingress : [];
    let status = container ? container.status : 'not_deployed';
    if (fileError && !container) status = 'error';
    const t = {
      name,
      uuid,
      ingress,
      hostnames: ingress.map((r) => r.hostname),
      status,
      autoStart: container ? container.autoStart : false,
      containerId: container ? container.id : null,
      startedAt: container ? container.startedAt : null,
      restartCount: container ? container.restartCount : 0,
      connections,
      system: false,
    };
    if (fileError) t.configError = fileError;
    return t;
  }

  async function readFileSafe(name) {
    try {
      return { file: await tunnelConfig.read(name), error: null };
    } catch (err) {
      if (err instanceof AppError && err.code === 'TUNNEL_NOT_FOUND') return { file: null, error: null };
      return { file: null, error: err instanceof AppError ? err.message : 'Configuración ilegible' };
    }
  }

  async function listManagedSafe() {
    try {
      return await docker.listManaged();
    } catch (err) {
      logger.warn('No se pudieron listar los contenedores', { error: err.message });
      return null;
    }
  }

  async function computeList() {
    const [names, containers, cfIndex] = await Promise.all([
      tunnelConfig.listNames(),
      listManagedSafe(),
      cloudflareIndex(),
    ]);
    const byLower = new Map();
    for (const n of names) byLower.set(n.toLowerCase(), { name: n, container: null });
    for (const c of containers || []) {
      if (!c.name) continue;
      const key = c.name.toLowerCase();
      const entry = byLower.get(key) || { name: c.name, container: null };
      entry.container = c;
      byLower.set(key, entry);
    }
    const nameSet = new Set(names);
    const tunnels = await Promise.all(
      [...byLower.values()].map(async ({ name, container }) => {
        const { file, error } = nameSet.has(name) ? await readFileSafe(name) : { file: null, error: null };
        return buildTunnel(name, file, container, cfIndex, error);
      }),
    );
    return tunnels.sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));
  }

  async function listTunnels() {
    if (listCache && Date.now() - listCache.at < listCacheMs) return listCache.value;
    const g = gen;
    if (listInflight && listInflight.gen === g) return listInflight.promise;
    const entry = { gen: g, promise: null };
    entry.promise = computeList()
      .then((value) => {
        if (g === gen) listCache = { at: Date.now(), value };
        return value;
      })
      .finally(() => {
        if (listInflight === entry) listInflight = null;
      });
    listInflight = entry;
    return entry.promise;
  }

  /** Resolve the canonical name (case-insensitive) among YAMLs/containers. */
  async function findTunnel(name) {
    assertTunnelName(name);
    const [{ file, error }, container, cfIndex] = await Promise.all([
      readFileSafe(name),
      docker.inspect(name).catch((err) => {
        if (err instanceof AppError && err.code === 'CONTAINER_NOT_MANAGED') throw err;
        return null;
      }),
      cloudflareIndex(),
    ]);
    const fileExists = Boolean(file) || Boolean(error);
    if (!fileExists && !container) return null;
    return buildTunnel(name, file, container, cfIndex, error);
  }

  async function getTunnel(name) {
    const t = await findTunnel(name);
    if (!t) throw new AppError(`No existe el túnel "${name}"`, { status: 404, code: 'TUNNEL_NOT_FOUND' });
    return t;
  }

  async function requireFile(name) {
    try {
      return await tunnelConfig.read(name);
    } catch (err) {
      if (err instanceof AppError && err.code === 'TUNNEL_NOT_FOUND') {
        throw new AppError(`No existe el túnel "${name}"`, { status: 404, code: 'TUNNEL_NOT_FOUND' });
      }
      throw err;
    }
  }

  async function freshTunnel(name) {
    invalidate();
    notifySoon();
    return getTunnel(name);
  }

  // --- system info -----------------------------------------------------------
  async function getSystemInfo() {
    const [cloudflaredVersion, authenticated, dockerOk, sys] = await Promise.all([
      cli.version(),
      cli.isAuthenticated(),
      docker.ping(),
      tunnelConfig.readSystemConfig().catch(() => null),
    ]);
    let systemTunnel = null;
    if (sys) {
      let running = false;
      let displayName = sys.name;
      if (authenticated) {
        const cfIndex = await cloudflareIndex();
        if (cfIndex && sys.uuid && cfIndex.has(sys.uuid)) {
          const t = cfIndex.get(sys.uuid);
          running = t.connections.length > 0;
          if (t.name) displayName = t.name;
        } else if (cfIndex && !sys.uuid) {
          const t = [...cfIndex.values()].find((x) => x.name === sys.name);
          running = Boolean(t && t.connections.length > 0);
        }
      }
      systemTunnel = { name: displayName, hostnames: sys.hostnames, running };
    }
    return {
      panelVersion: config.panelVersion,
      cloudflaredVersion,
      image: config.cloudflaredImage,
      authenticated,
      dockerOk,
      systemTunnel,
    };
  }

  // --- create ------------------------------------------------------------------
  async function assertNameFree(name) {
    const lower = name.toLowerCase();
    const sys = await tunnelConfig.readSystemConfig().catch(() => null);
    if (sys && sys.name.toLowerCase() === lower) {
      throw new AppError('Ese nombre lo usa el túnel del sistema', { status: 409, code: 'TUNNEL_EXISTS' });
    }
    const [names, container] = await Promise.all([tunnelConfig.listNames(), docker.inspect(name)]);
    if (names.some((n) => n.toLowerCase() === lower) || container) {
      throw new AppError(`Ya existe un túnel llamado "${name}" (los nombres no distinguen mayúsculas)`, {
        status: 409,
        code: 'TUNNEL_EXISTS',
      });
    }
    const cfList = await cli.listTunnels({ fresh: true });
    if (cfList.some((t) => t.name.toLowerCase() === lower)) {
      throw new AppError(`Ya existe un túnel llamado "${name}" en Cloudflare`, { status: 409, code: 'TUNNEL_EXISTS' });
    }
  }

  /**
   * Reject hostnames already used by another managed tunnel or by the host's
   * system tunnel: routing them would repoint that service's DNS record.
   * @param {string} name tunnel being created/edited (its own YAML is ignored)
   * @param {string[]} hostnames
   */
  async function assertHostnamesFree(name, hostnames) {
    if (!hostnames.length) return;
    const lower = name.toLowerCase();
    const owners = new Map(); // hostname -> {owner, label}
    const sys = await tunnelConfig.readSystemConfig().catch(() => null);
    if (sys) {
      for (const h of sys.hostnames || []) {
        owners.set(String(h).toLowerCase(), { owner: sys.name, label: `el túnel del sistema (${sys.name})` });
      }
    }
    const names = await tunnelConfig.listNames();
    await Promise.all(
      names
        .filter((n) => n.toLowerCase() !== lower)
        .map(async (n) => {
          const { file } = await readFileSafe(n);
          if (!file) return;
          for (const r of file.ingress) {
            const key = r.hostname ? r.hostname.toLowerCase() : '';
            if (key && !owners.has(key)) owners.set(key, { owner: n, label: `el túnel ${n}` });
          }
        }),
    );
    for (const h of hostnames) {
      const found = owners.get(h.toLowerCase());
      if (found) {
        throw new AppError(`El hostname ${h} ya lo usa ${found.label}`, {
          status: 409,
          code: 'HOSTNAME_IN_USE',
          details: { hostname: h, owner: found.owner },
        });
      }
    }
  }

  async function routeAll(target, hostnames, overwrite = false) {
    const done = [];
    for (const hostname of hostnames) {
      try {
        done.push(await cli.routeDns(target, hostname, { overwrite }));
      } catch (err) {
        err.routed = done;
        err.failedHostname = hostname;
        throw err;
      }
    }
    return done;
  }

  async function createTunnel(input) {
    const name = assertTunnelName(input && input.name);
    const ingress = assertIngress(input && input.ingress);
    const autoStart = input.autoStart === undefined ? true : input.autoStart;
    if (typeof autoStart !== 'boolean') {
      throw new AppError('autoStart debe ser verdadero o falso', { status: 400, code: 'VALIDATION_ERROR' });
    }
    const overwriteDns = assertOverwriteFlag(input.overwriteDns);
    tunnelConfig.pathFor(name); // rejects reserved names early

    return withLock(name, async () => {
      // 1. Preflight: nothing is created in Cloudflare unless every local
      //    prerequisite is satisfied.
      if (!(await cli.isAuthenticated())) {
        throw new AppError('El panel no tiene sesión en Cloudflare (falta cert.pem). Ejecuta "cloudflared tunnel login".', {
          status: 412,
          code: 'NOT_AUTHENTICATED',
        });
      }
      await docker.resolveCredentialsVolume();
      await assertNameFree(name);
      await assertHostnamesFree(name, ingress.map((r) => r.hostname));

      // 2. Cloudflare tunnel.
      const { uuid } = await cli.createTunnel(name);
      const rollbackTunnel = async () => {
        try {
          await cli.deleteTunnel(uuid);
          await cli.removeCredentials(uuid);
          return true;
        } catch (err) {
          logger.error('No se pudo revertir el túnel en Cloudflare', { name, uuid, error: err.message });
          return false;
        }
      };

      // 3. DNS routes.
      let dns;
      try {
        dns = await routeAll(uuid, ingress.map((r) => r.hostname), overwriteDns);
      } catch (err) {
        const routed = (err.routed || []).filter((d) => d.created).map((d) => d.hostname);
        const rolledBack = await rollbackTunnel();
        invalidate();
        if (err instanceof AppError && err.code === 'DNS_RECORD_EXISTS') {
          let msg = `${err.message}. No se creó el túnel.`;
          if (!rolledBack) msg += ' No se pudo eliminar el túnel en Cloudflare: bórralo a mano.';
          if (routed.length) msg += ` Rutas DNS ya creadas que debes borrar a mano: ${routed.join(', ')}.`;
          throw new AppError(msg, {
            status: 409,
            code: 'DNS_RECORD_EXISTS',
            details: { hostname: err.failedHostname || null, pendingDns: routed, rolledBack },
          });
        }
        const reason = err instanceof AppError ? err.message : 'error desconocido';
        let msg = `No se creó el túnel "${name}": ${reason}.`;
        msg += rolledBack
          ? ' Se eliminó el túnel de Cloudflare y no se creó ningún contenedor.'
          : ' No se pudo eliminar el túnel en Cloudflare: bórralo a mano.';
        if (routed.length) msg += ` Rutas DNS ya creadas que debes borrar a mano: ${routed.join(', ')}.`;
        throw new AppError(msg, {
          status: err instanceof AppError && err.status < 500 ? err.status : 502,
          code: 'DNS_ROUTE_FAILED',
          details: { failedHostname: err.failedHostname || null, pendingDns: routed, rolledBack },
        });
      }

      // 4. YAML.
      try {
        await tunnelConfig.write(name, { uuid, ingress });
      } catch (err) {
        await rollbackTunnel();
        invalidate();
        throw err;
      }

      // 5. Container (+ start). On failure the tunnel stays as not_deployed so
      //    "Desplegar" can retry without recreating it in Cloudflare.
      try {
        await docker.createTunnelContainer(name, { autoStart });
        if (autoStart) await docker.start(name);
      } catch (err) {
        invalidate();
        notifySoon();
        throw new AppError(
          `El túnel "${name}" se creó en Cloudflare pero no se pudo crear o iniciar su contenedor: ${err.message}. Usa "Desplegar" para reintentar.`,
          { status: err.status && err.status < 500 ? err.status : 500, code: 'CONTAINER_CREATE_FAILED', details: { dns } },
        );
      }
      logger.info('Túnel creado', { name, uuid, autoStart, hostnames: ingress.length });
      return { tunnel: await freshTunnel(name), dns };
    });
  }

  // --- update ingress ----------------------------------------------------------
  async function updateIngress(name, ingressInput, opts = {}) {
    assertTunnelName(name);
    const ingress = assertIngress(ingressInput);
    const overwriteDns = assertOverwriteFlag(opts.overwriteDns);
    return withLock(name, async () => {
      const file = await requireFile(name);
      const old = new Set(file.ingress.map((r) => r.hostname));
      const added = ingress.map((r) => r.hostname).filter((h) => !old.has(h));
      let dns = [];
      if (added.length) {
        await assertHostnamesFree(name, added);
        try {
          dns = await routeAll(file.uuid, added, overwriteDns);
        } catch (err) {
          const routed = (err.routed || []).map((d) => d.hostname);
          let msg = `No se guardaron los cambios: ${err.message}`;
          if (routed.length) msg += `. Rutas DNS ya creadas: ${routed.join(', ')}`;
          throw new AppError(msg, {
            status: err.status && err.status < 500 ? err.status : 502,
            code: err.code || 'DNS_ROUTE_FAILED',
            details: { hostname: err.failedHostname || null, failedHostname: err.failedHostname || null, routed },
          });
        }
      }
      await tunnelConfig.write(name, { uuid: file.uuid, ingress });
      const removed = [...old].filter((h) => !ingress.some((r) => r.hostname === h));
      const container = await docker.inspect(name);
      if (container && (container.status === 'running' || container.status === 'restarting')) {
        await docker.restart(name);
      }
      logger.info('Ingress actualizado', { name, added: added.length, removed: removed.length });
      return { tunnel: await freshTunnel(name), dns, pendingDns: removed };
    });
  }

  // --- lifecycle ---------------------------------------------------------------
  const lifecycle = (action) => async (name) => {
    assertTunnelName(name);
    return withLock(name, async () => {
      await docker[action](name);
      return freshTunnel(name);
    });
  };

  async function setAutoStart(name, enabled) {
    assertTunnelName(name);
    if (typeof enabled !== 'boolean') {
      throw new AppError('El campo "enabled" debe ser verdadero o falso', { status: 400, code: 'VALIDATION_ERROR' });
    }
    return withLock(name, async () => {
      await docker.setAutoStart(name, enabled);
      return freshTunnel(name);
    });
  }

  async function deploy(name) {
    assertTunnelName(name);
    return withLock(name, async () => {
      const file = await requireFile(name);
      if (await docker.inspect(name)) {
        throw new AppError(`El túnel "${name}" ya está desplegado`, { status: 409, code: 'CONTAINER_EXISTS' });
      }
      if (!(await cli.hasCredentials(file.uuid))) {
        throw new AppError(
          `Faltan las credenciales del túnel "${name}" (${file.uuid}.json) en el panel; no se puede desplegar`,
          { status: 412, code: 'CREDENTIALS_MISSING' },
        );
      }
      await docker.createTunnelContainer(name, { autoStart: true });
      await docker.start(name);
      logger.info('Túnel desplegado', { name });
      return freshTunnel(name);
    });
  }

  // --- delete --------------------------------------------------------------------
  async function deleteTunnel(name, confirm) {
    assertTunnelName(name);
    if (typeof confirm !== 'string' || confirm !== name) {
      throw new AppError(`Para eliminar escribe exactamente el nombre del túnel: ${name}`, {
        status: 400,
        code: 'CONFIRM_MISMATCH',
      });
    }
    return withLock(name, async () => {
      const t = await getTunnel(name);
      // 1. Container.
      await docker.remove(name);
      invalidate();
      // 2. Cloudflare (YAML kept on failure so the operation can be retried).
      const target = t.uuid || name;
      try {
        await cli.deleteTunnel(target);
      } catch (err) {
        notifySoon();
        throw new AppError(
          `Se eliminó el contenedor, pero no el túnel en Cloudflare: ${err.message}. Vuelve a intentarlo.`,
          { status: err.status && err.status < 500 ? err.status : 502, code: 'CLOUDFLARE_DELETE_FAILED' },
        );
      }
      // 3. YAML + credentials.
      await tunnelConfig.remove(name);
      if (t.uuid) await cli.removeCredentials(t.uuid).catch((err) => logger.warn('No se borraron las credenciales', { error: err.message }));
      invalidate();
      notifySoon();
      logger.info('Túnel eliminado', { name });
      return { deleted: name, pendingDns: t.hostnames };
    });
  }

  // --- logs ----------------------------------------------------------------------
  async function getLogs(name, lines) {
    assertTunnelName(name);
    return docker.logs(name, { tail: lines });
  }

  /** `onEnd` (optional) is called when the stream ends because the container stopped. */
  async function streamLogs(name, onLine, onError, onEnd) {
    assertTunnelName(name);
    return docker.streamLogs(name, { tail: LOG_STREAM_TAIL }, onLine, onError, onEnd);
  }

  // --- change notifications --------------------------------------------------------
  const listeners = new Set();
  let stopWatch = null;
  let debounceTimer = null;

  function notifySoon() {
    if (listeners.size === 0) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(async () => {
      debounceTimer = null;
      invalidate();
      let tunnels;
      try {
        tunnels = await listTunnels();
      } catch (err) {
        logger.warn('No se pudo refrescar la lista de túneles', { error: err.message });
        return;
      }
      for (const l of [...listeners]) {
        try {
          l(tunnels);
        } catch (err) {
          logger.warn('Error en un suscriptor de cambios', { error: err.message });
        }
      }
    }, debounceMs);
    if (debounceTimer.unref) debounceTimer.unref();
  }

  function onChange(listener) {
    listeners.add(listener);
    if (!stopWatch) {
      stopWatch = docker.watchEvents((evt) => {
        logger.debug('Evento de Docker', evt);
        invalidate();
        notifySoon();
      });
    }
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        if (stopWatch) stopWatch();
        stopWatch = null;
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = null;
      }
    };
  }

  return {
    getSystemInfo,
    listTunnels,
    getTunnel,
    createTunnel,
    updateIngress,
    start: lifecycle('start'),
    stop: lifecycle('stop'),
    restart: lifecycle('restart'),
    setAutoStart,
    deploy,
    deleteTunnel,
    getLogs,
    streamLogs,
    onChange,
    invalidate,
  };
}

module.exports = { createTunnelService, softTimeout };
