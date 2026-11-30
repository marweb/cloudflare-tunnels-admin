'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const session = require('express-session');
const { makeApp, login, request, testEnv } = require('./helpers');
const { createApp } = require('../src/app');
const { loadConfig } = require('../src/config');
const { createLogger } = require('../src/lib/logger');
const { AppError } = require('../src/middleware/errors');

test('security headers: strict CSP without inline scripts, no x-powered-by', async () => {
  const { app } = makeApp();
  const r = await request(app).get('/login').expect(200);
  const csp = r.headers['content-security-policy'];
  assert.ok(csp);
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /script-src-attr 'none'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /object-src 'none'/);
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval|https?:\/\//);
  assert.doesNotMatch(csp, /upgrade-insecure-requests/);
  assert.equal(r.headers['x-powered-by'], undefined);
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.equal(r.headers['cache-control'], 'no-store');
});

test('views contain no inline scripts or external origins', async () => {
  const { app } = makeApp();
  const agent = request.agent(app);
  const pages = [(await agent.get('/login')).text, (await agent.get('/nope')).text];
  await login(agent);
  pages.push((await agent.get('/')).text);
  for (const html of pages) {
    for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
      assert.match(m[1], /src="\//, 'script must be external same-origin');
      assert.equal(m[2].trim(), '', 'no inline script body');
    }
    assert.doesNotMatch(html, /\son[a-z]+=/i, 'no inline event handlers');
    assert.doesNotMatch(html, /(src|href)="https?:\/\//, 'no external origins');
  }
});

test('static assets are served with cache headers and without sessions', async () => {
  const config = loadConfig(testEnv({ NODE_ENV: 'production' }));
  const app = createApp({ config, logger: createLogger({ level: 'silent' }), sessionStore: new session.MemoryStore() });
  const r = await request(app).get('/img/favicon.svg').expect(200);
  assert.match(r.headers['cache-control'], /max-age=3600/);
  assert.ok(r.headers.etag);
  assert.equal(r.headers['set-cookie'], undefined);
  // Code and styles are always revalidated so modules never mix versions after a redeploy.
  for (const asset of ['/css/app.css', '/js/dashboard.mjs', '/js/lib/api.mjs', '/js/theme-init.js']) {
    const a = await request(app).get(asset).expect(200);
    assert.equal(a.headers['cache-control'], 'no-cache', asset);
    assert.ok(a.headers.etag, asset);
    await request(app).get(asset).set('If-None-Match', a.headers.etag).expect(304);
  }
});

test('404: JSON under /api (authenticated), HTML page otherwise', async () => {
  const { app } = makeApp();
  const agent = request.agent(app);
  await login(agent);
  const api = await agent.get('/api/nope').expect(404);
  assert.deepEqual(api.body, { success: false, error: 'Recurso no encontrado', code: 'NOT_FOUND' });
  const html = await request(app).get('/nope').expect(404);
  assert.match(html.headers['content-type'], /text\/html/);
  assert.match(html.text, /Página no encontrada/);
});

test('invalid JSON body -> 400 JSON in Spanish', async () => {
  const { app } = makeApp();
  const agent = request.agent(app);
  const { csrfToken } = await login(agent);
  const r = await agent
    .post('/auth/logout')
    .set('X-CSRF-Token', csrfToken)
    .set('Content-Type', 'application/json')
    .send('{"bad json')
    .expect(400);
  assert.deepEqual(r.body, { success: false, error: 'El cuerpo de la petición no es JSON válido', code: 'INVALID_JSON' });
});

test('error handler never exposes internals', async () => {
  const config = loadConfig(testEnv());
  const logger = createLogger({ level: 'silent' });
  const express = require('express');
  const { createErrorHandler } = require('../src/middleware/errors');
  const app = express();
  app.set('views', require('node:path').join(__dirname, '..', 'views'));
  app.set('view engine', 'ejs');
  app.locals.assetVersion = config.panelVersion;
  app.get('/api/boom', () => {
    throw new Error('secret internal detail /etc/cloudflared');
  });
  app.get('/api/known', () => {
    throw new AppError('No existe el túnel', { status: 404, code: 'TUNNEL_NOT_FOUND' });
  });
  app.get('/page', () => {
    throw new Error('stack here');
  });
  app.use((req, res, next) => {
    res.locals.csrfToken = '';
    res.locals.user = null;
    next();
  });
  app.use(createErrorHandler(logger));
  const boom = await request(app).get('/api/boom').expect(500);
  assert.deepEqual(boom.body, { success: false, error: 'Error interno del servidor', code: 'INTERNAL_ERROR' });
  const known = await request(app).get('/api/known').expect(404);
  assert.deepEqual(known.body, { success: false, error: 'No existe el túnel', code: 'TUNNEL_NOT_FOUND' });
  const page = await request(app).get('/page').set('Accept', 'text/html');
  assert.equal(page.status, 500);
  assert.doesNotMatch(page.text, /stack here/);
});

test('trust proxy honours X-Forwarded-Proto from loopback (secure cookie with COOKIE_SECURE=auto)', async () => {
  const { app } = makeApp();
  const r = await request(app).get('/auth/csrf').set('X-Forwarded-Proto', 'https').expect(200);
  const cookie = r.headers['set-cookie'].find((c) => c.startsWith('cfta.sid='));
  assert.match(cookie, /;\s*Secure/i);
  const plain = await request(app).get('/auth/csrf').expect(200);
  assert.doesNotMatch(plain.headers['set-cookie'][0], /;\s*Secure/i);
});

test('default session store is memorystore', () => {
  const config = loadConfig(testEnv());
  const app = createApp({ config, logger: createLogger({ level: 'silent' }) });
  const store = app.get('sessionStore');
  assert.equal(typeof store.stopInterval, 'function');
  store.stopInterval();
  assert.equal(typeof app.get('sessionMiddleware'), 'function');
});
