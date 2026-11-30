'use strict';

/**
 * Synchronizer-token CSRF protection. One random token per session, exposed
 * to views as `csrfToken` (rendered in <meta name="csrf-token">). Every
 * POST/PUT/PATCH/DELETE must send it in the `X-CSRF-Token` header.
 */

const crypto = require('node:crypto');

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
/** Lifetime of a session created before login (only holds the CSRF token). */
const ANONYMOUS_SESSION_MAX_AGE_MS = 30 * 60 * 1000;
const HEADER = 'x-csrf-token';

/**
 * Return the session's token, creating it if needed. Creating the token is
 * what persists an anonymous session, so those get a short lifetime (30 min)
 * instead of the 12 h of an authenticated one.
 */
function ensureCsrfToken(req) {
  if (!req.session) return '';
  if (typeof req.session.csrfToken !== 'string' || req.session.csrfToken.length !== 64) {
    req.session.csrfToken = crypto.randomBytes(32).toString('hex');
    if (req.session.authenticated !== true && req.session.cookie) {
      req.session.cookie.maxAge = ANONYMOUS_SESSION_MAX_AGE_MS;
    }
  }
  return req.session.csrfToken;
}

function tokensMatch(expected, provided) {
  if (typeof expected !== 'string' || typeof provided !== 'string') return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Middleware: on safe methods, makes `res.locals.csrfToken` available for
 * views (created lazily, only when a view or handler asks for it, so that
 * health checks and static files do not create sessions). On unsafe
 * methods, rejects with 403 unless the header matches.
 */
function csrfProtection(req, res, next) {
  Object.defineProperty(res.locals, 'csrfToken', {
    configurable: true,
    enumerable: true,
    get: () => ensureCsrfToken(req),
  });

  if (SAFE_METHODS.has(req.method)) {
    next();
    return;
  }
  const expected = req.session && req.session.csrfToken;
  const provided = req.get(HEADER);
  if (!tokensMatch(expected, provided)) {
    res.status(403).json({
      success: false,
      error: 'Token CSRF inválido o ausente. Recarga la página e inténtalo de nuevo.',
      code: 'CSRF_INVALID',
    });
    return;
  }
  next();
}

module.exports = { csrfProtection, ensureCsrfToken, tokensMatch, CSRF_HEADER: HEADER, ANONYMOUS_SESSION_MAX_AGE_MS };
