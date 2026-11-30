'use strict';

const test = require('node:test');
const { ANONYMOUS_SESSION_MAX_AGE_MS } = require('../src/middleware/csrf');
const { SESSION_MAX_AGE_MS } = require('../src/middleware/auth');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const { makeApp, login, getCsrf, sessionCookie, request, TEST_USER, TEST_PASSWORD, testEnv } = require('./helpers');
const { loadConfig } = require('../src/config');
const { createCredentialVerifier, safeEqual } = require('../src/middleware/auth');

test('login ok: sets authenticated session and returns redirect', async () => {
  const { app } = makeApp();
  const agent = request.agent(app);
  const { res, csrfToken } = await login(agent);
  assert.equal(res.status, 200);
  assert.deepEqual({ success: res.body.success, redirectTo: res.body.redirectTo }, { success: true, redirectTo: '/' });
  assert.match(csrfToken, /^[0-9a-f]{64}$/);
  const cookie = res.headers['set-cookie'].find((c) => c.startsWith('cfta.sid='));
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /SameSite=Strict/i);
  // Now authenticated: dashboard renders.
  const page = await agent.get('/').expect(200);
  assert.match(page.text, /Túneles/);
});

test('login fail: wrong password, wrong user, missing fields, non-string fields', async () => {
  const { app } = makeApp();
  const agent = request.agent(app);
  const bad = await login(agent, TEST_USER, 'nope');
  assert.equal(bad.res.status, 401);
  assert.deepEqual(bad.res.body, { success: false, error: 'Usuario o contraseña incorrectos', code: 'INVALID_CREDENTIALS' });
  assert.equal((await login(agent, 'root', TEST_PASSWORD)).res.status, 401);

  const csrf = await getCsrf(agent);
  for (const body of [{}, { username: TEST_USER }, { username: ['admin'], password: TEST_PASSWORD }, { username: TEST_USER, password: { $ne: 1 } }, { username: 'a'.repeat(300), password: 'x' }]) {
    const r = await agent.post('/auth/login').set('X-CSRF-Token', csrf).send(body);
    assert.equal(r.status, 400, JSON.stringify(body).slice(0, 60));
    assert.equal(r.body.code, 'MISSING_CREDENTIALS');
  }
  // Still not authenticated.
  await agent.get('/api/anything').expect(401);
});

test('session is regenerated on login (no fixation)', async () => {
  const { app } = makeApp();
  const agent = request.agent(app);
  const pre = await agent.get('/auth/csrf').expect(200);
  const before = sessionCookie(pre);
  assert.ok(before, 'pre-login session cookie expected');
  const { res } = await login(agent);
  const after = sessionCookie(res);
  assert.ok(after);
  assert.notEqual(after, before);
  // The pre-login session id must not be authenticated.
  await request(app).get('/api/tunnels').set('Cookie', before).expect(401);
  await request(app).get('/').set('Cookie', after).expect(200);
});

test('logout destroys the session', async () => {
  const { app } = makeApp();
  const agent = request.agent(app);
  const { csrfToken } = await login(agent);
  const out = await agent.post('/auth/logout').set('X-CSRF-Token', csrfToken).expect(200);
  assert.deepEqual(out.body, { success: true, redirectTo: '/login' });
  await agent.get('/').expect(302).expect('Location', '/login');
});

test('rate limit: 10 failed attempts per window, then 429', async () => {
  const { app } = makeApp();
  const agent = request.agent(app);
  const csrf = await getCsrf(agent);
  for (let i = 0; i < 10; i++) {
    await agent.post('/auth/login').set('X-CSRF-Token', csrf).send({ username: TEST_USER, password: 'bad' }).expect(401);
  }
  const blocked = await agent.post('/auth/login').set('X-CSRF-Token', csrf).send({ username: TEST_USER, password: TEST_PASSWORD });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.code, 'RATE_LIMITED');
  assert.match(blocked.body.error, /Demasiados intentos/);
});

test('rate limit does not count successful logins', async () => {
  const { app } = makeApp({ loginRateLimit: { limit: 2 } });
  for (let i = 0; i < 4; i++) {
    const agent = request.agent(app);
    assert.equal((await login(agent)).res.status, 200);
  }
});

test('credential check is timing-safe and never short-circuits', async (t) => {
  const config = loadConfig(testEnv());
  const verify = createCredentialVerifier(config);
  const spy = t.mock.method(crypto, 'timingSafeEqual');
  assert.equal(await verify('wrong-user', TEST_PASSWORD), false);
  // Both username and password compared even when the username is wrong.
  assert.equal(spy.mock.callCount(), 2);
  assert.equal(await verify(TEST_USER, TEST_PASSWORD), true);
  assert.equal(await verify(TEST_USER, TEST_PASSWORD + 'x'), false);
  assert.equal(await verify(TEST_USER, ''), false);
  assert.equal(await verify(undefined, undefined), false);
  assert.equal(safeEqual('a', 'a'.repeat(1000)), false);
});

test('bcrypt ADMIN_PASSWORD_HASH works', async () => {
  const hash = bcrypt.hashSync('hash-pass', 4);
  const config = loadConfig(testEnv({ ADMIN_PASSWORD: '', ADMIN_PASSWORD_HASH: hash }));
  const verify = createCredentialVerifier(config);
  assert.equal(await verify(TEST_USER, 'hash-pass'), true);
  assert.equal(await verify(TEST_USER, 'wrong'), false);
  assert.equal(await verify('other', 'hash-pass'), false);
});

test('unconfigured credentials never authenticate', async () => {
  const config = loadConfig({ NODE_ENV: 'development', LOG_LEVEL: 'silent' });
  const verify = createCredentialVerifier(config);
  assert.equal(await verify('', ''), false);
});

test('requireAuth: /api -> 401 JSON, pages -> redirect /login, /api/health public', async () => {
  const { app } = makeApp();
  const r = await request(app).get('/api/tunnels').expect(401);
  assert.deepEqual(r.body, { success: false, error: 'Sesión no iniciada o expirada', code: 'UNAUTHENTICATED' });
  await request(app).get('/api/does-not-exist').expect(401);
  await request(app).get('/').expect(302).expect('Location', '/login');
  await request(app).get('/').set('Accept', 'application/json').expect(401);
  const h = await request(app).get('/api/health').expect(200);
  assert.deepEqual(h.body, { ok: true });
  assert.equal(h.headers['set-cookie'], undefined, 'health must not create sessions');
});

test('GET /login renders the form; redirects when already logged in; /auth/login redirects', async () => {
  const { app } = makeApp();
  const agent = request.agent(app);
  const page = await agent.get('/login').expect(200);
  assert.match(page.text, /<meta name="csrf-token" content="[0-9a-f]{64}">/);
  assert.match(page.text, /Iniciar sesión/);
  await request(app).get('/auth/login').expect(302).expect('Location', '/login');
  await login(agent);
  await agent.get('/login').expect(302).expect('Location', '/');
});

test('anonymous sessions: short lifetime, restored to 12 h on login', async () => {
  const { app } = makeApp();
  const agent = request.agent(app);
  const anon = await agent.get('/auth/csrf').expect(200);
  const anonCookie = (anon.headers['set-cookie'] || []).find((c) => c.startsWith('cfta.sid='));
  const anonExp = new Date(/Expires=([^;]+)/.exec(anonCookie)[1]).getTime();
  assert.ok(anonExp - Date.now() <= ANONYMOUS_SESSION_MAX_AGE_MS + 5000, 'pre-login cookie lasts ~30 min');
  const { res } = await login(agent);
  const authCookie = (res.headers['set-cookie'] || []).find((c) => c.startsWith('cfta.sid='));
  const authExp = new Date(/Expires=([^;]+)/.exec(authCookie)[1]).getTime();
  assert.ok(authExp - Date.now() > SESSION_MAX_AGE_MS - 60000, 'authenticated cookie lasts 12 h');
});

test('anonymous session-creating routes are rate limited; 404 pages create no session', async () => {
  const session = require('express-session');
  const store = new session.MemoryStore();
  const { app } = makeApp({ anonRateLimit: { limit: 3 }, sessionStore: store });
  for (let i = 0; i < 3; i++) await request(app).get('/login').expect(200);
  const limited = await request(app).get('/login').expect(429);
  assert.equal(limited.body.code, 'RATE_LIMITED');
  await request(app).get('/auth/csrf').expect(200);
  for (let i = 0; i < 5; i++) {
    const nf = await request(app).get(`/no-existe-${i}`).expect(404);
    assert.equal(nf.headers['set-cookie'], undefined, '404 must not create a session');
  }
  const count = await new Promise((resolve) => store.length((err, n) => resolve(n)));
  assert.equal(count, 4, 'only the 3 /login + 1 /auth/csrf sessions exist');
});
