'use strict';

const session = require('express-session');
const request = require('supertest');
const { loadConfig } = require('../src/config');
const { createLogger } = require('../src/lib/logger');
const { createApp } = require('../src/app');

const TEST_USER = 'admin';
const TEST_PASSWORD = 'contraseña-de-prueba-123';

function testEnv(overrides = {}) {
  return {
    NODE_ENV: 'test',
    ADMIN_USERNAME: TEST_USER,
    ADMIN_PASSWORD: TEST_PASSWORD,
    SESSION_SECRET: 'a'.repeat(48),
    CONFIG_DIR: '/tmp/cfta-test-config',
    CREDENTIALS_DIR: '/tmp/cfta-test-creds',
    LOG_LEVEL: 'silent',
    ...overrides,
  };
}

function makeApp(opts = {}) {
  const config = opts.config || loadConfig(testEnv(opts.env));
  const logger = createLogger({ level: 'silent' });
  const app = createApp({
    config,
    logger,
    sessionStore: opts.sessionStore || new session.MemoryStore(),
    loginRateLimit: opts.loginRateLimit,
    apiRateLimit: opts.apiRateLimit,
    anonRateLimit: opts.anonRateLimit,
    tunnelService: opts.tunnelService,
  });
  return { app, config, logger };
}

/** Fetch a CSRF token (creates the session cookie in the agent). */
async function getCsrf(agent) {
  const res = await agent.get('/auth/csrf').expect(200);
  return res.body.csrfToken;
}

/** Log in with an agent; returns {res, csrfToken} (token after regeneration). */
async function login(agent, username = TEST_USER, password = TEST_PASSWORD) {
  const csrf = await getCsrf(agent);
  const res = await agent
    .post('/auth/login')
    .set('X-CSRF-Token', csrf)
    .send({ username, password });
  return { res, csrfToken: res.body.csrfToken };
}

function sessionCookie(res) {
  const raw = res.headers['set-cookie'] || [];
  const c = raw.find((x) => x.startsWith('cfta.sid='));
  return c ? c.split(';')[0] : null;
}

module.exports = { TEST_USER, TEST_PASSWORD, testEnv, makeApp, getCsrf, login, sessionCookie, request };
