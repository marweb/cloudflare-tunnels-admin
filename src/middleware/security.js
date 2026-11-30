'use strict';

/**
 * HTTP hardening: helmet with a strict CSP (no inline scripts, no external
 * origins) and rate limiters.
 */

const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');

/**
 * Helmet configuration. `upgrade-insecure-requests` is disabled because the
 * panel is commonly reached over plain http://IP:3033 on the LAN. HSTS is
 * sent without includeSubDomains so it never affects sibling hostnames of a
 * tunnel domain.
 */
function securityHeaders() {
  return helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        scriptSrcAttr: ["'none'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", 'data:'],
        fontSrc: ["'self'"],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
      },
    },
    strictTransportSecurity: { maxAge: 15552000, includeSubDomains: false },
    crossOriginEmbedderPolicy: false,
    referrerPolicy: { policy: 'same-origin' },
  });
}

/**
 * Login limiter: 10 failed attempts per 15 min per IP.
 * @param {object} [opts]
 * @param {number} [opts.windowMs=900000]
 * @param {number} [opts.limit=10]
 */
function loginRateLimiter(opts = {}) {
  return rateLimit({
    windowMs: opts.windowMs ?? 15 * 60 * 1000,
    limit: opts.limit ?? 10,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skipSuccessfulRequests: true,
    validate: { trustProxy: false, xForwardedForHeader: false },
    handler: (req, res) => {
      res.status(429).json({
        success: false,
        error: 'Demasiados intentos de inicio de sesión. Espera 15 minutos e inténtalo de nuevo.',
        code: 'RATE_LIMITED',
      });
    },
  });
}

/**
 * Limiter for anonymous endpoints that create a session (GET /login,
 * GET /auth/csrf): 60 requests per minute per IP.
 * @param {object} [opts]
 * @param {number} [opts.windowMs=60000]
 * @param {number} [opts.limit=60]
 */
function anonymousRateLimiter(opts = {}) {
  return rateLimit({
    windowMs: opts.windowMs ?? 60 * 1000,
    limit: opts.limit ?? 60,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    validate: { trustProxy: false, xForwardedForHeader: false },
    handler: (req, res) => {
      res.status(429).json({
        success: false,
        error: 'Demasiadas peticiones. Espera un momento.',
        code: 'RATE_LIMITED',
      });
    },
  });
}

/**
 * General API limiter (generous; protects against runaway clients).
 * @param {object} [opts]
 * @param {number} [opts.windowMs=60000]
 * @param {number} [opts.limit=600]
 */
function apiRateLimiter(opts = {}) {
  return rateLimit({
    windowMs: opts.windowMs ?? 60 * 1000,
    limit: opts.limit ?? 600,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    validate: { trustProxy: false, xForwardedForHeader: false },
    handler: (req, res) => {
      res.status(429).json({
        success: false,
        error: 'Demasiadas peticiones. Espera un momento.',
        code: 'RATE_LIMITED',
      });
    },
  });
}

module.exports = { securityHeaders, loginRateLimiter, anonymousRateLimiter, apiRateLimiter };
