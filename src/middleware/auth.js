'use strict';

/**
 * Session setup, credential verification and route guards.
 */

const crypto = require('node:crypto');
const session = require('express-session');
const createMemoryStore = require('memorystore');
const bcrypt = require('bcryptjs');

const SESSION_COOKIE_NAME = 'cfta.sid';
const SESSION_MAX_AGE_MS = 12 * 60 * 60 * 1000; // 12 h, refreshed on activity
const SESSION_STORE_MAX = 10_000;

/**
 * @param {import('../config').Config} config
 * @param {object} [opts]
 * @param {session.Store} [opts.store] injectable store (tests); defaults to memorystore
 * @returns {{middleware: import('express').RequestHandler, store: session.Store}}
 */
function createSessionMiddleware(config, opts = {}) {
  let store = opts.store;
  if (!store) {
    const MemoryStore = createMemoryStore(session);
    // Bounded: anonymous sessions are short-lived and rate limited; `max` is a
    // last-resort cap so memory can never grow without limit.
    store = new MemoryStore({ checkPeriod: 15 * 60 * 1000, max: SESSION_STORE_MAX });
  }
  const middleware = session({
    name: SESSION_COOKIE_NAME,
    secret: config.sessionSecret,
    store,
    resave: false,
    saveUninitialized: false,
    rolling: true,
    proxy: undefined, // follow app's `trust proxy`
    cookie: {
      httpOnly: true,
      sameSite: 'strict',
      secure: config.cookieSecure, // 'auto' | true | false
      maxAge: SESSION_MAX_AGE_MS,
      path: '/',
    },
  });
  return { middleware, store };
}

/** Constant-time string comparison (hash both sides so lengths match). */
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a), 'utf8').digest();
  const hb = crypto.createHash('sha256').update(String(b), 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
}

/**
 * Build a credential verifier. Always performs the same work whether the
 * username matches or not, so response time does not reveal valid usernames.
 * @param {import('../config').Config} config
 * @returns {(username: string, password: string) => Promise<boolean>}
 */
function createCredentialVerifier(config) {
  const expectedUser = config.adminUsername;
  const hash = config.adminPasswordHash;
  const plain = config.adminPassword;
  // Dummy hash with the same cost so the bcrypt path costs the same on mismatch.
  const configured = Boolean(expectedUser && (hash || plain));

  return async function verifyCredentials(username, password) {
    if (typeof username !== 'string' || typeof password !== 'string') return false;
    const userOk = safeEqual(username, expectedUser);
    let passOk;
    if (hash) {
      passOk = await bcrypt.compare(password, hash);
    } else {
      passOk = safeEqual(password, plain);
    }
    return configured && userOk && passOk;
  };
}

const wantsJson = (req) =>
  req.originalUrl === '/api' ||
  req.originalUrl.startsWith('/api/') ||
  req.xhr ||
  req.accepts(['html', 'json']) === 'json';

/** Guard: `/api` and JSON clients get 401 JSON; pages are redirected to /login. */
function requireAuth(req, res, next) {
  if (req.session && req.session.authenticated === true) {
    next();
    return;
  }
  if (wantsJson(req)) {
    res.status(401).json({ success: false, error: 'Sesión no iniciada o expirada', code: 'UNAUTHENTICATED' });
    return;
  }
  res.redirect(302, '/login');
}

/** Expose session info to views. */
function sessionLocals(req, res, next) {
  const s = req.session;
  res.locals.user = s && s.authenticated ? { username: s.username } : null;
  next();
}

/** Promisified session helpers. */
const regenerateSession = (req) =>
  new Promise((resolve, reject) => req.session.regenerate((err) => (err ? reject(err) : resolve())));
const saveSession = (req) =>
  new Promise((resolve, reject) => req.session.save((err) => (err ? reject(err) : resolve())));
const destroySession = (req) =>
  new Promise((resolve, reject) => req.session.destroy((err) => (err ? reject(err) : resolve())));

module.exports = {
  SESSION_COOKIE_NAME,
  SESSION_MAX_AGE_MS,
  SESSION_STORE_MAX,
  createSessionMiddleware,
  createCredentialVerifier,
  safeEqual,
  requireAuth,
  sessionLocals,
  regenerateSession,
  saveSession,
  destroySession,
};
