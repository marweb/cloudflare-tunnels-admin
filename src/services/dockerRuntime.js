'use strict';

/**
 * Tunnel containers via dockerode.
 *
 * Container contract (must match production exactly, see docs/ARCHITECTURE.md):
 *   name   `cftunnel-<name lower-cased>` (validation.tunnelContainerName)
 *   labels `cf-tunnels-admin.managed=true`, `cf-tunnels-admin.tunnel=<Name>`
 *   image  config.cloudflaredImage, NetworkMode host, User config.tunnelUid
 *   RestartPolicy `unless-stopped` (autoStart) | `no`
 *   mounts `<configDir>/<Name>.yml` -> /etc/cloudflared/config.yml:ro,
 *          volume <credentialsVolume> -> /home/appuser/.cloudflared:ro
 *   cmd    ['tunnel','--no-autoupdate','--config','/etc/cloudflared/config.yml','run']
 * Autostart toggle = container.update({RestartPolicy}) without recreating.
 * Containers without the managed label are never touched.
 *
 * @typedef {object} ContainerState
 * @property {string} id
 * @property {string} name          tunnel name (from label)
 * @property {string} containerName
 * @property {'running'|'stopped'|'restarting'|'error'} status
 * @property {boolean} autoStart    RestartPolicy === 'unless-stopped'
 * @property {string|null} startedAt
 * @property {number} restartCount
 *
 * @typedef {object} DockerRuntime
 * @property {() => Promise<boolean>} ping
 * @property {() => Promise<string>} resolveCredentialsVolume
 * @property {() => Promise<ContainerState[]>} listManaged
 * @property {(name: string) => Promise<ContainerState|null>} inspect
 * @property {(name: string, opts: {autoStart: boolean}) => Promise<ContainerState>} createTunnelContainer
 * @property {(name: string) => Promise<void>} start
 * @property {(name: string) => Promise<void>} stop
 * @property {(name: string) => Promise<void>} restart
 * @property {(name: string) => Promise<void>} remove
 * @property {(name: string, enabled: boolean) => Promise<void>} setAutoStart
 * @property {(name: string, opts: {tail: number}) => Promise<string>} logs
 * @property {(name: string, opts: {tail: number}, onLine: (line: string) => void, onError: (err: Error) => void, onEnd?: () => void) => Promise<() => void>} streamLogs
 * @property {(onEvent: (evt: {name: string, action: string}) => void) => () => void} watchEvents
 */

const { tunnelContainerName, assertTunnelName, safeConfigPath, MAX_LOG_LINES } = require('../lib/validation');
const { AppError } = require('../middleware/errors');

const LABEL_MANAGED = 'cf-tunnels-admin.managed';
const LABEL_TUNNEL = 'cf-tunnels-admin.tunnel';
const TUNNEL_CONFIG_PATH = '/etc/cloudflared/config.yml';
const TUNNEL_CREDENTIALS_PATH = '/home/appuser/.cloudflared';
const TUNNEL_CMD = Object.freeze(['tunnel', '--no-autoupdate', '--config', TUNNEL_CONFIG_PATH, 'run']);
const API_TIMEOUT_MS = 20_000;
const PULL_TIMEOUT_MS = 5 * 60_000;
const EVENT_RECONNECT_MS = 5_000;
const WATCHED_ACTIONS = ['create', 'start', 'restart', 'stop', 'die', 'kill', 'destroy', 'update', 'pause', 'unpause', 'oom', 'rename'];
const MAX_LINE_LENGTH = 8 * 1024;

function withTimeout(promise, ms, what) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new AppError(`Docker no respondió a tiempo (${what})`, { status: 504, code: 'DOCKER_TIMEOUT' })),
      ms,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const statusCode = (err) => err && (err.statusCode || err.status);

/** Docker's multiplexed stream framing: 8-byte header [type,0,0,0,size(4)]. */
function createDemuxer(onData) {
  let buf = Buffer.alloc(0);
  let raw = null; // null = undecided; true = not multiplexed (TTY)
  return (chunk) => {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    if (raw === null) {
      const probe = Buffer.concat([buf, data]);
      if (probe.length < 8) {
        buf = probe;
        return;
      }
      raw = !(probe[0] <= 2 && probe[1] === 0 && probe[2] === 0 && probe[3] === 0);
      buf = Buffer.alloc(0);
      if (raw) {
        onData(probe.toString('utf8'));
        return;
      }
      buf = probe;
    } else if (raw) {
      onData(data.toString('utf8'));
      return;
    } else {
      buf = Buffer.concat([buf, data]);
    }
    while (buf.length >= 8) {
      const size = buf.readUInt32BE(4);
      if (buf.length < 8 + size) break;
      onData(buf.subarray(8, 8 + size).toString('utf8'));
      buf = buf.subarray(8 + size);
    }
  };
}

/** Demultiplex a complete logs buffer into text. */
function demuxBuffer(buffer) {
  if (buffer.length < 8) return buffer.toString('utf8');
  let out = '';
  createDemuxer((s) => {
    out += s;
  })(buffer);
  return out;
}

/** Turn text chunks into complete lines. */
function createLineSplitter(onLine) {
  let rest = '';
  const push = (chunk) => {
    rest += chunk;
    let idx;
    while ((idx = rest.indexOf('\n')) !== -1) {
      const line = rest.slice(0, idx).replace(/\r$/, '');
      rest = rest.slice(idx + 1);
      if (line) onLine(line.slice(0, MAX_LINE_LENGTH));
    }
    if (rest.length > MAX_LINE_LENGTH) {
      onLine(rest.slice(0, MAX_LINE_LENGTH));
      rest = '';
    }
  };
  push.flush = () => {
    if (rest) onLine(rest.slice(0, MAX_LINE_LENGTH));
    rest = '';
  };
  return push;
}

function mapStatus(state) {
  const s = state && state.Status;
  if (s === 'running') return state.Restarting ? 'restarting' : 'running';
  if (s === 'restarting') return 'restarting';
  if (s === 'dead') return 'error';
  if (s === 'exited' && state.ExitCode && ![0, 130, 137, 143].includes(state.ExitCode)) return 'error';
  return 'stopped';
}

/** inspect() result -> ContainerState */
function toState(info) {
  const labels = (info.Config && info.Config.Labels) || {};
  const started = info.State && info.State.StartedAt;
  return {
    id: info.Id,
    name: labels[LABEL_TUNNEL] || '',
    containerName: String(info.Name || '').replace(/^\//, ''),
    status: mapStatus(info.State),
    autoStart: Boolean(info.HostConfig && info.HostConfig.RestartPolicy && info.HostConfig.RestartPolicy.Name === 'unless-stopped'),
    startedAt: started && !started.startsWith('0001-') ? started : null,
    restartCount: Number(info.RestartCount) || 0,
  };
}

/**
 * @param {object} deps
 * @param {import('../config').Config} deps.config
 * @param {ReturnType<import('../lib/logger').createLogger>} deps.logger
 * @param {import('dockerode')} [deps.docker] injectable for tests; default `new Docker()` (socket)
 * @param {number} [deps.reconnectMs]
 * @returns {DockerRuntime}
 */
function createDockerRuntime(deps) {
  const { config, logger } = deps;
  let docker = deps.docker;
  if (!docker) {
    const Docker = require('dockerode');
    docker = new Docker({ socketPath: '/var/run/docker.sock' });
  }
  const reconnectMs = deps.reconnectMs ?? EVENT_RECONNECT_MS;

  function dockerError(err, what) {
    if (err instanceof AppError) return err;
    const code = err && err.code;
    if (code === 'ENOENT' || code === 'ECONNREFUSED' || code === 'EACCES') {
      return new AppError('Docker no está disponible para el panel (revisa el montaje de /var/run/docker.sock)', {
        status: 503,
        code: 'DOCKER_UNAVAILABLE',
        cause: err,
      });
    }
    logger.warn(`Docker falló: ${what}`, { error: err && err.message, statusCode: statusCode(err) });
    return new AppError(`Docker no pudo ${what}`, { status: 502, code: 'DOCKER_ERROR', cause: err });
  }

  async function call(promiseFactory, what, ms = API_TIMEOUT_MS) {
    try {
      return await withTimeout(Promise.resolve().then(promiseFactory), ms, what);
    } catch (err) {
      throw dockerError(err, what);
    }
  }

  async function ping() {
    try {
      await withTimeout(Promise.resolve().then(() => docker.ping()), 5_000, 'ping');
      return true;
    } catch {
      return false;
    }
  }

  let resolvedVolume = config.credentialsVolume || null;
  async function resolveCredentialsVolume() {
    if (resolvedVolume) return resolvedVolume;
    let info;
    try {
      info = await withTimeout(docker.getContainer(config.panelContainerName).inspect(), API_TIMEOUT_MS, 'inspeccionar el panel');
    } catch (err) {
      if (statusCode(err) !== 404) throw dockerError(err, 'inspeccionar el contenedor del panel');
      info = null;
    }
    const mount =
      info && Array.isArray(info.Mounts)
        ? info.Mounts.find((m) => m.Type === 'volume' && m.Destination === config.credentialsDir && m.Name)
        : null;
    if (!mount) {
      throw new AppError(
        `No se encontró el volumen de credenciales: define CREDENTIALS_VOLUME o monta un volumen en ${config.credentialsDir} del contenedor ${config.panelContainerName}`,
        { status: 500, code: 'CREDENTIALS_VOLUME_MISSING' },
      );
    }
    resolvedVolume = mount.Name;
    logger.info('Volumen de credenciales detectado', { volume: resolvedVolume });
    return resolvedVolume;
  }

  /** Raw inspect of the tunnel's container; null if missing; 409 if not managed. */
  async function inspectRaw(name) {
    const cname = tunnelContainerName(name);
    let info;
    try {
      info = await withTimeout(docker.getContainer(cname).inspect(), API_TIMEOUT_MS, 'inspeccionar');
    } catch (err) {
      if (statusCode(err) === 404) return null;
      throw dockerError(err, 'consultar el contenedor');
    }
    const labels = (info.Config && info.Config.Labels) || {};
    if (labels[LABEL_MANAGED] !== 'true') {
      throw new AppError(`Existe un contenedor ${cname} que no gestiona el panel; no se tocará`, {
        status: 409,
        code: 'CONTAINER_NOT_MANAGED',
      });
    }
    if (labels[LABEL_TUNNEL] !== name) {
      // cftunnel-evapi belongs to "EVapi"; "evapi" must not act on it.
      throw new AppError(`El contenedor ${cname} pertenece al túnel "${labels[LABEL_TUNNEL] || '?'}"`, {
        status: 409,
        code: 'CONTAINER_NAME_CONFLICT',
      });
    }
    return info;
  }

  async function inspect(name) {
    const info = await inspectRaw(name);
    return info ? toState(info) : null;
  }

  async function requireContainer(name) {
    const info = await inspectRaw(name);
    if (!info) {
      throw new AppError(`El túnel "${name}" no tiene contenedor; despliégalo primero`, { status: 409, code: 'NOT_DEPLOYED' });
    }
    return docker.getContainer(info.Id);
  }

  async function listManaged() {
    const list = await call(
      () => docker.listContainers({ all: true, filters: { label: [`${LABEL_MANAGED}=true`] } }),
      'listar contenedores',
    );
    const infos = await Promise.all(
      list.map((c) =>
        withTimeout(docker.getContainer(c.Id).inspect(), API_TIMEOUT_MS, 'inspeccionar').catch((err) => {
          if (statusCode(err) === 404) return null; // removed meanwhile
          throw dockerError(err, 'inspeccionar contenedores');
        }),
      ),
    );
    return infos.filter((i) => i && i.Config && i.Config.Labels && i.Config.Labels[LABEL_MANAGED] === 'true').map(toState);
  }

  async function ensureImage() {
    const image = config.cloudflaredImage;
    try {
      await withTimeout(docker.getImage(image).inspect(), API_TIMEOUT_MS, 'inspeccionar imagen');
      return;
    } catch (err) {
      if (statusCode(err) !== 404) throw dockerError(err, 'consultar la imagen de cloudflared');
    }
    logger.info('Descargando imagen', { image });
    await call(
      () =>
        new Promise((resolve, reject) => {
          docker.pull(image, (err, stream) => {
            if (err) return reject(err);
            docker.modem.followProgress(stream, (e) => (e ? reject(e) : resolve()));
          });
        }),
      'descargar la imagen de cloudflared',
      PULL_TIMEOUT_MS,
    );
  }

  /** Exact production container spec. */
  function buildSpec(name, autoStart, volume) {
    return {
      name: tunnelContainerName(name),
      Image: config.cloudflaredImage,
      Cmd: [...TUNNEL_CMD],
      User: config.tunnelUid,
      Labels: { [LABEL_MANAGED]: 'true', [LABEL_TUNNEL]: name },
      HostConfig: {
        NetworkMode: 'host',
        RestartPolicy: { Name: autoStart ? 'unless-stopped' : 'no', MaximumRetryCount: 0 },
        Mounts: [
          { Type: 'bind', Source: safeConfigPath(config.configDir, name), Target: TUNNEL_CONFIG_PATH, ReadOnly: true },
          { Type: 'volume', Source: volume, Target: TUNNEL_CREDENTIALS_PATH, ReadOnly: true },
        ],
      },
    };
  }

  async function createTunnelContainer(name, opts = {}) {
    assertTunnelName(name);
    const existing = await inspectRaw(name);
    if (existing) {
      throw new AppError(`El túnel "${name}" ya tiene un contenedor`, { status: 409, code: 'CONTAINER_EXISTS' });
    }
    const volume = await resolveCredentialsVolume();
    await ensureImage();
    const spec = buildSpec(name, opts.autoStart !== false, volume);
    const container = await call(() => docker.createContainer(spec), 'crear el contenedor');
    logger.info('Contenedor creado', { name, container: spec.name, autoStart: opts.autoStart !== false });
    const info = await call(() => container.inspect(), 'consultar el contenedor');
    return toState(info);
  }

  const ignore304 = (err) => {
    if (statusCode(err) === 304) return; // already in the requested state
    throw err;
  };

  async function start(name) {
    const c = await requireContainer(name);
    await call(() => c.start().catch(ignore304), 'iniciar el contenedor');
    logger.info('Contenedor iniciado', { name });
  }

  async function stop(name) {
    const c = await requireContainer(name);
    await call(() => c.stop({ t: 10 }).catch(ignore304), 'detener el contenedor');
    logger.info('Contenedor detenido', { name });
  }

  async function restart(name) {
    const c = await requireContainer(name);
    await call(() => c.restart({ t: 10 }), 'reiniciar el contenedor');
    logger.info('Contenedor reiniciado', { name });
  }

  async function remove(name) {
    const info = await inspectRaw(name);
    if (!info) return;
    const c = docker.getContainer(info.Id);
    await call(() => c.stop({ t: 10 }).catch(ignore304), 'detener el contenedor');
    await call(
      () =>
        c.remove({ force: true }).catch((err) => {
          if (statusCode(err) !== 404) throw err;
        }),
      'eliminar el contenedor',
    );
    logger.info('Contenedor eliminado', { name });
  }

  async function setAutoStart(name, enabled) {
    if (typeof enabled !== 'boolean') {
      throw new AppError('El valor de auto-arranque debe ser verdadero o falso', { status: 400, code: 'VALIDATION_ERROR' });
    }
    const c = await requireContainer(name);
    await call(
      () => c.update({ RestartPolicy: { Name: enabled ? 'unless-stopped' : 'no', MaximumRetryCount: 0 } }),
      'cambiar el auto-arranque',
    );
    logger.info('Auto-arranque actualizado', { name, enabled });
  }

  const clampTail = (tail) => Math.min(Math.max(1, Number.isInteger(tail) ? tail : 200), MAX_LOG_LINES);

  async function logs(name, opts = {}) {
    const c = await requireContainer(name);
    const data = await call(
      () => c.logs({ stdout: true, stderr: true, follow: false, tail: clampTail(opts.tail), timestamps: false }),
      'leer los logs',
    );
    return Buffer.isBuffer(data) ? demuxBuffer(data) : String(data || '');
  }

  /**
   * Follow a container's logs. When the stream ends on its own (the container
   * stopped or restarted) `onEnd` is called; without `onEnd`, `onError`
   * receives a LOGS_ENDED AppError so callers never keep a dead stream.
   */
  async function streamLogs(name, opts, onLine, onError, onEnd) {
    const c = await requireContainer(name);
    const stream = await call(
      () => c.logs({ stdout: true, stderr: true, follow: true, tail: clampTail(opts && opts.tail), timestamps: false }),
      'seguir los logs',
    );
    let stopped = false;
    const split = createLineSplitter((line) => {
      if (!stopped) onLine(line);
    });
    const demux = createDemuxer(split);
    const onDataFn = (chunk) => demux(chunk);
    const onErr = (err) => {
      if (stopped) return;
      stopFn();
      onError(dockerError(err, 'seguir los logs'));
    };
    const onStreamEnd = () => {
      if (stopped) return;
      split.flush();
      stopFn();
      if (typeof onEnd === 'function') onEnd();
      else onError(new AppError('El contenedor se detuvo; la transmisión de logs terminó', { status: 410, code: 'LOGS_ENDED' }));
    };
    stream.on('data', onDataFn);
    stream.on('error', onErr);
    stream.on('end', onStreamEnd);
    stream.on('close', onStreamEnd);
    function stopFn() {
      if (stopped) return;
      stopped = true;
      stream.removeListener('data', onDataFn);
      stream.removeListener('end', onStreamEnd);
      stream.removeListener('close', onStreamEnd);
      // Keep a no-op error listener: destroy() may still emit.
      stream.removeListener('error', onErr);
      stream.on('error', () => {});
      if (typeof stream.destroy === 'function') stream.destroy();
    }
    return stopFn;
  }

  function watchEvents(onEvent) {
    let stopped = false;
    let current = null;
    let timer = null;

    const schedule = () => {
      if (stopped || timer) return;
      timer = setTimeout(() => {
        timer = null;
        connect();
      }, reconnectMs);
      if (timer.unref) timer.unref();
    };

    function connect() {
      if (stopped) return;
      Promise.resolve()
        .then(() =>
          docker.getEvents({
            filters: { type: ['container'], label: [`${LABEL_MANAGED}=true`], event: WATCHED_ACTIONS },
          }),
        )
        .then((stream) => {
          if (stopped) {
            if (stream && stream.destroy) stream.destroy();
            return;
          }
          current = stream;
          const split = createLineSplitter((line) => {
            let evt;
            try {
              evt = JSON.parse(line);
            } catch {
              return;
            }
            const attrs = (evt.Actor && evt.Actor.Attributes) || {};
            const action = String(evt.Action || evt.status || '');
            if (attrs[LABEL_TUNNEL]) onEvent({ name: attrs[LABEL_TUNNEL], action });
          });
          stream.on('data', (chunk) => split(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)));
          const retry = () => {
            if (current !== stream) return; // stale stream or already handled
            current = null;
            schedule();
          };
          stream.on('error', (err) => {
            logger.debug('Flujo de eventos de Docker con error', { error: err.message });
            retry();
          });
          stream.on('end', retry);
          stream.on('close', retry);
        })
        .catch((err) => {
          logger.debug('No se pudo suscribir a eventos de Docker', { error: err && err.message });
          schedule();
        });
    }

    connect();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      if (current) {
        const s = current;
        current = null;
        s.on('error', () => {});
        if (typeof s.destroy === 'function') s.destroy();
      }
    };
  }

  return {
    ping,
    resolveCredentialsVolume,
    listManaged,
    inspect,
    createTunnelContainer,
    start,
    stop,
    restart,
    remove,
    setAutoStart,
    logs,
    streamLogs,
    watchEvents,
  };
}

module.exports = {
  createDockerRuntime,
  createDemuxer,
  demuxBuffer,
  createLineSplitter,
  mapStatus,
  toState,
  LABEL_MANAGED,
  LABEL_TUNNEL,
  TUNNEL_CMD,
};
