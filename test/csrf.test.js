'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { makeApp, login, getCsrf, request } = require('./helpers');
const { tokensMatch } = require('../src/middleware/csrf');

test('mutations without CSRF token -> 403 (anonymous)', async () => {
  const { app } = makeApp();
  const r = await request(app).post('/auth/login').send({ username: 'a', password: 'b' }).expect(403);
  assert.equal(r.body.success, false);
  assert.equal(r.body.code, 'CSRF_INVALID');
  assert.match(r.body.error, /CSRF/);
});

test('mutations without or with a wrong token -> 403 (authenticated), every unsafe method', async () => {
  const { app } = makeApp();
  const agent = request.agent(app);
  const { csrfToken } = await login(agent);
  for (const method of ['post', 'put', 'patch', 'delete']) {
    await agent[method]('/api/tunnels').expect(403);
    await agent[method]('/api/tunnels').set('X-CSRF-Token', 'f'.repeat(64)).expect(403);
    await agent[method]('/api/tunnels').set('X-CSRF-Token', csrfToken.slice(0, 10)).expect(403);
  }
  await agent.post('/auth/logout').expect(403);
  // With the right token the request passes CSRF (logout succeeds).
  await agent.post('/auth/logout').set('X-CSRF-Token', csrfToken).expect(200);
});

test('token from another session is rejected', async () => {
  const { app } = makeApp();
  const a = request.agent(app);
  const b = request.agent(app);
  const tokenA = await getCsrf(a);
  await getCsrf(b);
  await b.post('/auth/login').set('X-CSRF-Token', tokenA).send({ username: 'x', password: 'y' }).expect(403);
});

test('token is rotated with the session on login', async () => {
  const { app } = makeApp();
  const agent = request.agent(app);
  const before = await getCsrf(agent);
  const { csrfToken } = await login(agent);
  assert.notEqual(before, csrfToken);
  await agent.post('/auth/logout').set('X-CSRF-Token', before).expect(403);
});

test('safe methods do not need a token', async () => {
  const { app } = makeApp();
  await request(app).get('/api/health').expect(200);
  await request(app).head('/api/health').expect(200);
});

test('tokensMatch', () => {
  assert.equal(tokensMatch('abc', 'abc'), true);
  assert.equal(tokensMatch('abc', 'abd'), false);
  assert.equal(tokensMatch('abc', undefined), false);
  assert.equal(tokensMatch(undefined, undefined), false);
  assert.equal(tokensMatch('abc', 'abcd'), false);
});
