'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { io: ioClient } = require('socket.io-client');
const { makeApp, login, request, sessionCookie } = require('./helpers');
const { attachSocket, socketAuth } = require('../src/realtime/socket');

async function startServer() {
  const { app, logger } = makeApp();
  const server = http.createServer(app);
  const io = attachSocket(server, app.get('sessionMiddleware'), { logger });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    app,
    url,
    close: () => new Promise((resolve) => io.close(() => resolve())),
  };
}

function connect(url, opts) {
  return new Promise((resolve) => {
    const socket = ioClient(url, { reconnection: false, timeout: 3000, forceNew: true, ...opts });
    socket.on('connect', () => resolve({ ok: true, socket }));
    socket.on('connect_error', (err) => {
      socket.close();
      resolve({ ok: false, err });
    });
  });
}

test('socket rejects unauthenticated clients (websocket and polling)', async (t) => {
  const srv = await startServer();
  t.after(srv.close);
  for (const transports of [['websocket'], ['polling']]) {
    const r = await connect(srv.url, { transports });
    assert.equal(r.ok, false, transports[0]);
    assert.equal(r.err.message, 'No autorizado');
    assert.deepEqual(r.err.data, { code: 'UNAUTHENTICATED' });
  }
});

test('socket rejects a forged or pre-login session cookie', async (t) => {
  const srv = await startServer();
  t.after(srv.close);
  const anon = await request(srv.url).get('/auth/csrf');
  const preLogin = sessionCookie(anon);
  for (const cookie of [preLogin, 'cfta.sid=s%3Aforged.signature']) {
    const r = await connect(srv.url, { transports: ['websocket'], extraHeaders: { Cookie: cookie } });
    assert.equal(r.ok, false);
    assert.equal(r.err.message, 'No autorizado');
  }
});

test('socket accepts an authenticated session', async (t) => {
  const srv = await startServer();
  t.after(srv.close);
  const agent = request.agent(srv.url);
  const { res } = await login(agent);
  const cookie = sessionCookie(res);
  for (const transports of [['websocket'], ['polling']]) {
    const r = await connect(srv.url, { transports, extraHeaders: { Cookie: cookie } });
    assert.equal(r.ok, true, transports[0]);
    r.socket.close();
  }
});

test('socketAuth unit', () => {
  let got;
  socketAuth({ request: { session: { authenticated: true } } }, (e) => (got = e));
  assert.equal(got, undefined);
  socketAuth({ request: { session: { authenticated: 'yes' } } }, (e) => (got = e));
  assert.equal(got.message, 'No autorizado');
  socketAuth({ request: {} }, (e) => (got = e));
  assert.equal(got.message, 'No autorizado');
});
