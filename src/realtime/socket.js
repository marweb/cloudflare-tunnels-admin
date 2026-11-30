'use strict';

/**
 * Socket.io wiring. Authentication is enforced here: the Express session
 * middleware runs on the handshake (io.engine.use) and `io.use` rejects any
 * socket whose session is not `authenticated`.
 *
 * Events (contract):
 *   client -> server: `logs:subscribe {name}`, `logs:unsubscribe {name}`
 *   server -> client: `logs:line {name, line}`, `logs:error {name, error}`,
 *                     `tunnels:update {tunnels}` (Docker events, 500 ms debounce)
 * There is exactly ONE `io.on('connection')`, registered here.
 *
 * Hardening:
 * - `allowRequest` rejects cross-origin handshakes (CORS does not apply to
 *   WebSocket upgrades): the Origin must match the Host (or X-Forwarded-Host)
 *   or be listed in ALLOWED_ORIGINS.
 * - Sockets are indexed by session id: `io.disconnectSession(sid)` closes them
 *   on logout, a periodic check closes sockets whose session expired or was
 *   destroyed, and every `logs:subscribe` reloads the session first.
 */

const { Server } = require('socket.io');
const { isTunnelName } = require('../lib/validation');
const { AppError } = require('../middleware/errors');

const UNAUTHORIZED_MESSAGE = 'No autorizado';
const MAX_STREAMS_PER_SOCKET = 5;
const SESSION_CHECK_MS = 60_000;
const LOGS_ENDED_MESSAGE = 'El contenedor se detuvo; la transmisión de logs terminó';

/**
 * Build the Socket.io `allowRequest` hook. Requests without an Origin header
 * (non-browser clients) are allowed: they still need a valid session cookie.
 * @param {string[]} [allowedOrigins] extra lower-cased origins (scheme://host[:port])
 */
function createOriginCheck(allowedOrigins = []) {
  const extra = new Set(allowedOrigins.map((o) => String(o).toLowerCase()));
  return function allowRequest(req, callback) {
    const origin = req.headers.origin;
    if (!origin) {
      callback(null, true);
      return;
    }
    let u;
    try {
      u = new URL(origin);
    } catch {
      callback(null, false);
      return;
    }
    if (extra.has(u.origin.toLowerCase())) {
      callback(null, true);
      return;
    }
    const originHost = u.host.toLowerCase();
    const hosts = [req.headers.host, req.headers['x-forwarded-host']]
      .filter((h) => typeof h === 'string' && h)
      .flatMap((h) => h.split(','))
      .map((h) => h.trim().toLowerCase());
    callback(null, hosts.includes(originHost));
  };
}

/** Only AppError messages (Spanish, curated) reach clients. */
function publicMessage(err) {
  return err instanceof AppError ? err.message : 'No se pudieron leer los logs';
}

/**
 * Socket.io middleware: allow only authenticated sessions.
 * Exported separately so it can be unit tested.
 */
function socketAuth(socket, next) {
  const s = socket.request && socket.request.session;
  if (s && s.authenticated === true) {
    next();
    return;
  }
  const err = new Error(UNAUTHORIZED_MESSAGE);
  err.data = { code: 'UNAUTHENTICATED' };
  next(err);
}

/**
 * @param {import('node:http').Server} server
 * @param {import('express').RequestHandler} sessionMiddleware the same instance the Express app uses
 * @param {object} deps
 * @param {ReturnType<import('../lib/logger').createLogger>} deps.logger
 * @param {ReturnType<import('../services/tunnelService').createTunnelService>} [deps.tunnelService]
 * @param {ReturnType<import('../services/dockerRuntime').createDockerRuntime>} [deps.dockerRuntime]
 * @param {import('express-session').Store} [deps.sessionStore] enables the periodic session check
 * @param {string[]} [deps.allowedOrigins] extra origins allowed to connect
 * @param {number} [deps.sessionCheckMs=60000]
 * @returns {import('socket.io').Server & {disconnectSession: (sid: string) => number, stopRealtime: () => void}}
 */
function attachSocket(server, sessionMiddleware, deps) {
  const log = deps.logger.child('socket');
  const io = new Server(server, {
    serveClient: true, // /socket.io/socket.io.js (same origin, no CDN)
    cors: undefined, // same-origin only
    maxHttpBufferSize: 64 * 1024,
    pingInterval: 25_000,
    pingTimeout: 20_000,
    allowRequest: createOriginCheck(deps.allowedOrigins || []),
  });

  /** @type {Map<string, Set<import('socket.io').Socket>>} */
  const bySession = new Map();
  const sessionIdOf = (socket) => (socket.request && socket.request.sessionID) || null;

  /** Disconnect every socket of a session (logout). Returns how many were closed. */
  function disconnectSession(sid) {
    const set = sid ? bySession.get(sid) : null;
    if (!set) return 0;
    const list = [...set];
    bySession.delete(sid);
    for (const socket of list) socket.disconnect(true);
    if (list.length) log.debug('Sockets cerrados por fin de sesión', { count: list.length });
    return list.length;
  }

  /** Is the socket's session still present in the store and authenticated? */
  function reloadSession(socket) {
    return new Promise((resolve) => {
      const s = socket.request && socket.request.session;
      if (!s || typeof s.reload !== 'function') {
        resolve(Boolean(s && s.authenticated === true));
        return;
      }
      s.reload((err) => {
        const fresh = socket.request.session;
        resolve(!err && Boolean(fresh && fresh.authenticated === true));
      });
    });
  }

  // Run the Express session middleware on the handshake request only.
  io.engine.use((req, res, next) => {
    if (req._query && req._query.sid !== undefined) {
      next(); // subsequent polling requests of an established connection
      return;
    }
    sessionMiddleware(req, res, next);
  });
  io.use(socketAuth);

  const service = deps.tunnelService;

  io.on('connection', (socket) => {
    log.debug('Cliente conectado', { id: socket.id });
    const sid = sessionIdOf(socket);
    if (sid) {
      if (!bySession.has(sid)) bySession.set(sid, new Set());
      bySession.get(sid).add(socket);
    }
    /** @type {Map<string, {stop: (() => void)|null, cancelled: boolean}>} */
    const streams = new Map();

    const stopStream = (name) => {
      const entry = streams.get(name);
      if (!entry) return;
      streams.delete(name);
      entry.cancelled = true;
      if (entry.stop) {
        try {
          entry.stop();
        } catch (err) {
          log.debug('Error al cerrar un flujo de logs', { error: err.message });
        }
      }
    };

    socket.on('logs:subscribe', (payload) => {
      const name = payload && typeof payload === 'object' ? payload.name : undefined;
      if (!isTunnelName(name)) {
        socket.emit('logs:error', { name: typeof name === 'string' ? name.slice(0, 64) : null, error: 'Nombre de túnel no válido' });
        return;
      }
      if (streams.has(name)) return; // already streaming to this socket
      if (streams.size >= MAX_STREAMS_PER_SOCKET) {
        socket.emit('logs:error', { name, error: `Máximo ${MAX_STREAMS_PER_SOCKET} logs en vivo a la vez` });
        return;
      }
      if (!service) {
        socket.emit('logs:error', { name, error: 'Los logs en vivo no están disponibles' });
        return;
      }
      const entry = { stop: null, cancelled: false };
      streams.set(name, entry);
      const onLine = (line) => {
        if (!entry.cancelled) socket.emit('logs:line', { name, line });
      };
      const onError = (err) => {
        if (entry.cancelled) return;
        stopStream(name);
        socket.emit('logs:error', { name, error: publicMessage(err), code: (err && err.code) || 'LOGS_ERROR' });
      };
      // The container stopped or restarted: the follow stream is over. Free the
      // slot so the client can subscribe again.
      const onEnd = () => {
        if (entry.cancelled) return;
        stopStream(name);
        socket.emit('logs:error', { name, error: LOGS_ENDED_MESSAGE, code: 'LOGS_ENDED' });
      };
      reloadSession(socket)
        .then((ok) => {
          if (!ok) {
            entry.cancelled = true;
            streams.delete(name);
            socket.emit('logs:error', { name, error: 'Sesión no iniciada o expirada', code: 'UNAUTHENTICATED' });
            socket.disconnect(true);
            return undefined;
          }
          if (entry.cancelled) return undefined;
          return service.streamLogs(name, onLine, onError, onEnd);
        })
        .then((stop) => {
          // Unsubscribed or disconnected while the stream was opening.
          if (entry.cancelled) {
            if (typeof stop === 'function') stop();
            return;
          }
          entry.stop = typeof stop === 'function' ? stop : null;
        })
        .catch(onError);
    });

    socket.on('logs:unsubscribe', (payload) => {
      const name = payload && typeof payload === 'object' ? payload.name : undefined;
      if (typeof name === 'string') stopStream(name);
    });

    socket.on('disconnect', (reason) => {
      for (const name of [...streams.keys()]) stopStream(name);
      const set = sid ? bySession.get(sid) : null;
      if (set) {
        set.delete(socket);
        if (set.size === 0) bySession.delete(sid);
      }
      log.debug('Cliente desconectado', { id: socket.id, reason });
    });
  });

  // tunnels:update from Docker events (debounced 500 ms inside tunnelService).
  let stopUpdates = null;
  if (service && typeof service.onChange === 'function') {
    stopUpdates = service.onChange((tunnels) => {
      io.emit('tunnels:update', { tunnels });
    });
  }
  // Periodic check: close sockets whose session expired or was destroyed
  // outside of /auth/logout (e.g. the 12 h expiry).
  let checkTimer = null;
  const store = deps.sessionStore;
  if (store && typeof store.get === 'function') {
    checkTimer = setInterval(() => {
      for (const sid of [...bySession.keys()]) {
        store.get(sid, (err, sess) => {
          if (err) return; // transient store error: keep the sockets
          if (!sess || sess.authenticated !== true) disconnectSession(sid);
        });
      }
    }, deps.sessionCheckMs ?? SESSION_CHECK_MS);
    if (checkTimer.unref) checkTimer.unref();
  }

  const cleanup = () => {
    if (stopUpdates) stopUpdates();
    stopUpdates = null;
    if (checkTimer) clearInterval(checkTimer);
    checkTimer = null;
  };
  // io.close() closes the HTTP server, which emits 'close'.
  server.once('close', cleanup);
  io.stopRealtime = cleanup;
  io.disconnectSession = disconnectSession;

  return io;
}

module.exports = {
  attachSocket,
  socketAuth,
  createOriginCheck,
  UNAUTHORIZED_MESSAGE,
  MAX_STREAMS_PER_SOCKET,
  LOGS_ENDED_MESSAGE,
};
