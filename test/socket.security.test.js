'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { io: ioClient } = require('socket.io-client');
const { makeApp, login, request, sessionCookie } = require('./helpers');
const { attachSocket, createOriginCheck, LOGS_ENDED_MESSAGE } = require('../src/realtime/socket');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 2000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await wait(5);
  }
  assert.fail('condition not met in time');
};

function fakeService() {
  const svc = {
    open: new Map(),
    opened: 0,
    async streamLogs(name, onLine, onError, onEnd) {
      svc.opened++;
      svc.open.set(name, { onLine, onError, onEnd });
      return () => {};
    },
    onChange() {
      return () => {};
    },
  };
  return svc;
}

async function startServer(t, extra = {}) {
  const { app, logger } = makeApp();
  const server = http.createServer(app);
  const io = attachSocket(server, app.get('sessionMiddleware'), {
    logger,
    tunnelService: extra.svc,
    sessionStore: app.get('sessionStore'),
    allowedOrigins: extra.allowedOrigins,
    sessionCheckMs: extra.sessionCheckMs,
  });
  app.set('onLogout', (sid) => io.disconnectSession(sid));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const agent = request.agent(url);
  const { res, csrfToken } = await login(agent);
  const cookie = sessionCookie(res);
  const sockets = [];
  const connect = (headers = {}) =>
    new Promise((resolve) => {
      const s = ioClient(url, {
        transports: ['websocket'],
        reconnection: false,
        forceNew: true,
        timeout: 3000,
        extraHeaders: { Cookie: cookie, ...headers },
      });
      sockets.push(s);
      s.on('connect', () => resolve({ ok: true, socket: s }));
      s.on('connect_error', (err) => resolve({ ok: false, err }));
    });
  t.after(
    () =>
      new Promise((resolve) => {
        for (const s of sockets) s.close();
        io.close(() => resolve());
      }),
  );
  return { app, io, url, agent, csrfToken, connect };
}

test('socket: a foreign Origin is rejected even with a valid session cookie', async (t) => {
  const srv = await startServer(t);
  const host = new URL(srv.url).host;
  const foreign = await srv.connect({ Origin: 'https://evil.example.com' });
  assert.equal(foreign.ok, false, 'cross-site websocket must fail');
  const same = await srv.connect({ Origin: `http://${host}` });
  assert.equal(same.ok, true, 'same-origin websocket is allowed');
  const none = await srv.connect();
  assert.equal(none.ok, true, 'no Origin (non-browser client) still needs the cookie and is allowed');
});

test('socket: ALLOWED_ORIGINS adds extra origins', async (t) => {
  const srv = await startServer(t, { allowedOrigins: ['https://panel.example.com'] });
  assert.equal((await srv.connect({ Origin: 'https://panel.example.com' })).ok, true);
  assert.equal((await srv.connect({ Origin: 'https://app.example.com' })).ok, false);
});

test('createOriginCheck unit: Host, X-Forwarded-Host and malformed origins', () => {
  const check = createOriginCheck([]);
  const run = (headers) => {
    let out;
    check({ headers }, (err, ok) => (out = ok));
    return out;
  };
  assert.equal(run({ host: 'panel.example.com', origin: 'https://panel.example.com' }), true);
  assert.equal(run({ host: '127.0.0.1:3033', 'x-forwarded-host': 'panel.example.com', origin: 'https://panel.example.com' }), true);
  assert.equal(run({ host: 'panel.example.com', origin: 'https://app.example.com' }), false);
  assert.equal(run({ host: 'panel.example.com', origin: 'null' }), false);
  assert.equal(run({ host: 'panel.example.com' }), true);
});

test('socket: logout disconnects the open sockets of that session', async (t) => {
  const srv = await startServer(t);
  const r = await srv.connect();
  assert.equal(r.ok, true);
  let reason = null;
  r.socket.on('disconnect', (why) => (reason = why));
  await srv.agent.post('/auth/logout').set('X-CSRF-Token', srv.csrfToken).expect(200);
  await until(() => reason !== null);
  assert.equal(reason, 'io server disconnect');
  assert.equal(r.socket.connected, false);
  // Reconnecting with the old cookie is refused.
  const again = await srv.connect();
  assert.equal(again.ok, false);
  assert.equal(again.err.message, 'No autorizado');
});

test('socket: periodic check closes sockets whose session disappeared', async (t) => {
  const srv = await startServer(t, { sessionCheckMs: 30 });
  const r = await srv.connect();
  assert.equal(r.ok, true);
  await wait(80);
  assert.equal(r.socket.connected, true, 'a live session keeps its socket');
  // Simulate expiry: clear the store directly (no logout hook).
  await new Promise((resolve) => srv.app.get('sessionStore').clear(resolve));
  await until(() => !r.socket.connected);
});

test('socket: logs:subscribe re-validates the session', async (t) => {
  const svc = fakeService();
  const srv = await startServer(t, { svc });
  const r = await srv.connect();
  const errors = [];
  r.socket.on('logs:error', (m) => errors.push(m));
  await new Promise((resolve) => srv.app.get('sessionStore').clear(resolve));
  r.socket.emit('logs:subscribe', { name: 'EVapi' });
  await until(() => !r.socket.connected);
  assert.equal(svc.opened, 0, 'no log stream for an expired session');
});

test('socket: a log stream that ends (container stopped) is reported and can be re-subscribed', async (t) => {
  const svc = fakeService();
  const srv = await startServer(t, { svc });
  const r = await srv.connect();
  const errors = [];
  r.socket.on('logs:error', (m) => errors.push(m));
  r.socket.emit('logs:subscribe', { name: 'EVapi' });
  await until(() => svc.open.has('EVapi'));
  svc.open.get('EVapi').onEnd();
  await until(() => errors.length === 1);
  assert.deepEqual(errors[0], { name: 'EVapi', error: LOGS_ENDED_MESSAGE, code: 'LOGS_ENDED' });
  r.socket.emit('logs:subscribe', { name: 'EVapi' });
  await until(() => svc.opened === 2);
});
