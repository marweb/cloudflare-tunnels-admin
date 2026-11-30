'use strict';

/**
 * /auth routes (JSON). All POSTs need the X-CSRF-Token header (global CSRF middleware).
 *   GET  /auth/csrf    -> {success, csrfToken}
 *   POST /auth/login   {username, password} -> {success, redirectTo, csrfToken}
 *   POST /auth/logout  -> {success, redirectTo}
 *   GET  /auth/login   -> 302 /login (compatibility with v1 links)
 */

const express = require('express');
const {
  SESSION_COOKIE_NAME,
  SESSION_MAX_AGE_MS,
  createCredentialVerifier,
  regenerateSession,
  saveSession,
  destroySession,
} = require('../middleware/auth');
const { ensureCsrfToken } = require('../middleware/csrf');
const { loginRateLimiter, anonymousRateLimiter } = require('../middleware/security');
const { asyncHandler } = require('../middleware/errors');

const MAX_FIELD_LENGTH = 256;

/**
 * @param {object} deps
 * @param {import('../config').Config} deps.config
 * @param {ReturnType<import('../lib/logger').createLogger>} deps.logger
 * @param {{windowMs?: number, limit?: number}} [deps.loginRateLimit]
 * @param {{windowMs?: number, limit?: number}} [deps.anonRateLimit] limiter for GET /auth/csrf
 *
 * On logout the hook `app.get('onLogout')` (if set) is called with the old
 * session id, so the realtime layer can close that session's sockets.
 */
function createAuthRouter(deps) {
  const { config, logger } = deps;
  const log = logger.child('auth');
  const verifyCredentials = createCredentialVerifier(config);
  const router = express.Router();

  router.get('/login', (req, res) => res.redirect(302, '/login'));

  router.get('/csrf', anonymousRateLimiter(deps.anonRateLimit), (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, csrfToken: ensureCsrfToken(req) });
  });

  router.post(
    '/login',
    loginRateLimiter(deps.loginRateLimit),
    asyncHandler(async (req, res) => {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const { username, password } = body;
      if (
        typeof username !== 'string' ||
        typeof password !== 'string' ||
        !username ||
        !password ||
        username.length > MAX_FIELD_LENGTH ||
        password.length > MAX_FIELD_LENGTH
      ) {
        res.status(400).json({ success: false, error: 'Usuario y contraseña son obligatorios', code: 'MISSING_CREDENTIALS' });
        return;
      }

      const ok = await verifyCredentials(username, password);
      if (!ok) {
        log.warn('Intento de inicio de sesión fallido', { ip: req.ip });
        res.status(401).json({ success: false, error: 'Usuario o contraseña incorrectos', code: 'INVALID_CREDENTIALS' });
        return;
      }

      // Prevent session fixation: new session id on privilege change.
      await regenerateSession(req);
      req.session.authenticated = true;
      req.session.username = config.adminUsername;
      req.session.loginAt = new Date().toISOString();
      // Pre-login sessions are short-lived (see ensureCsrfToken); restore the full lifetime.
      req.session.cookie.maxAge = SESSION_MAX_AGE_MS;
      const csrfToken = ensureCsrfToken(req);
      await saveSession(req);

      log.info('Inicio de sesión correcto', { ip: req.ip });
      res.json({ success: true, redirectTo: '/', csrfToken });
    }),
  );

  router.post(
    '/logout',
    asyncHandler(async (req, res) => {
      const sid = req.sessionID;
      if (req.session) await destroySession(req);
      const onLogout = req.app.get('onLogout');
      if (sid && typeof onLogout === 'function') {
        try {
          onLogout(sid);
        } catch (err) {
          log.warn('No se pudieron cerrar las conexiones en tiempo real de la sesión', { error: err.message });
        }
      }
      res.clearCookie(SESSION_COOKIE_NAME, { path: '/', httpOnly: true, sameSite: 'strict' });
      res.json({ success: true, redirectTo: '/login' });
    }),
  );

  return router;
}

module.exports = { createAuthRouter };
