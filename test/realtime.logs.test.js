'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { io: ioClient } = require('socket.io-client');
const { makeApp, login, request, sessionCookie } = require('./helpers');
const { attachSocket, MAX_STREAMS_PER_SOCKET } = require('../src/realtime/socket');
const { AppError } = require('../src/middleware/errors');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** tunnelService double tracking open log streams and change listeners. */
function fakeService({ openDelay = 0 } = {}) {
  const svc = {
    open: new Map(), // name -> {onLine, onError, stopped}
    opened: 0,
    stopped: 0,
    listeners: new Set(),
    unsubscribed: 0,
    async streamLogs(name, onLine, onError) {
      if (name === 'NoDesplegado') {
        throw new AppError('El túnel "NoDesplegado" no tiene contenedor; despliégalo primero', { status: 409, code: 'NOT_DEPLOYED' });
      }
      if (name === 'Interno') throw new Error('secret /var/run/docker.sock');
      if (openDelay) await wait(openDelay);
      svc.opened++;
      const entry = { onLine, onError, stopped: false };
      svc.open.set(name, entry);
      return () => {
        entry.stopped = true;
        svc.stopped++;
      };
    },
    onChange(listener) {
      svc.listeners.add(listener);
      return () => {
        svc.listeners.delete(listener);
        svc.unsubscribed++;
      };
    },
  };
  return svc;
}

async function startServer(t, svc) {
  const { app, logger } = makeApp();
  const server = http.createServer(app);
  const io = attachSocket(server, app.get('sessionMiddleware'), { logger, tunnelService: svc });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const agent = request.agent(url);
  const { res } = await login(agent);
  const cookie = sessionCookie(res);
  const sockets = [];
  const connect = () =>
    new Promise((resolve, reject) => {
      const s = ioClient(url, { transports: ['websocket'], reconnection: false, forceNew: true, extraHeaders: { Cookie: cookie } });
      sockets.push(s);
      s.on('connect', () => resolve(s));
      s.on('connect_error', reject);
    });
  const close = () =>
    new Promise((resolve) => {
      for (const s of sockets) s.close();
      io.close(() => resolve());
    });
  t.after(close);
  return { io, connect, close };
}

const until = async (fn, ms = 1000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await wait(5);
  }
  assert.fail('condition not met in time');
};

test('realtime: logs:subscribe streams lines and unsubscribe stops the stream', async (t) => {
  const svc = fakeService();
  const { connect } = await startServer(t, svc);
  const s = await connect();
  const lines = [];
  s.on('logs:line', (m) => lines.push(m));
  s.emit('logs:subscribe', { name: 'EVapi' });
  s.emit('logs:subscribe', { name: 'EVapi' }); // duplicate ignored
  await until(() => svc.open.has('EVapi'));
  svc.open.get('EVapi').onLine('INF Registered tunnel connection');
  await until(() => lines.length === 1);
  assert.deepEqual(lines[0], { name: 'EVapi', line: 'INF Registered tunnel connection' });
  assert.equal(svc.opened, 1);
  s.emit('logs:unsubscribe', { name: 'EVapi' });
  await until(() => svc.stopped === 1);
  svc.open.get('EVapi').onLine('after unsubscribe');
  await wait(30);
  assert.equal(lines.length, 1);
});

test('realtime: disconnect stops every stream (no leaks)', async (t) => {
  const svc = fakeService();
  const { connect } = await startServer(t, svc);
  const s = await connect();
  s.emit('logs:subscribe', { name: 'A' });
  s.emit('logs:subscribe', { name: 'B' });
  await until(() => svc.opened === 2);
  s.close();
  await until(() => svc.stopped === 2);
  assert.ok([...svc.open.values()].every((e) => e.stopped));
});

test('realtime: a stream opened after unsubscribe/disconnect is closed immediately', async (t) => {
  const svc = fakeService({ openDelay: 40 });
  const { connect } = await startServer(t, svc);
  const s = await connect();
  s.emit('logs:subscribe', { name: 'Lento' });
  await wait(5);
  s.emit('logs:unsubscribe', { name: 'Lento' });
  await until(() => svc.opened === 1);
  await until(() => svc.stopped === 1);
  const s2 = await connect();
  s2.emit('logs:subscribe', { name: 'Lento2' });
  await wait(5);
  s2.close();
  await until(() => svc.opened === 2);
  await until(() => svc.stopped === 2);
});

test('realtime: invalid names, service errors and the per-socket limit emit logs:error', async (t) => {
  const svc = fakeService();
  const { connect } = await startServer(t, svc);
  const s = await connect();
  const errors = [];
  s.on('logs:error', (m) => errors.push(m));
  s.emit('logs:subscribe', { name: '../etc' });
  s.emit('logs:subscribe', null);
  s.emit('logs:subscribe', { name: 'NoDesplegado' });
  s.emit('logs:subscribe', { name: 'Interno' });
  await until(() => errors.length === 4);
  assert.equal(errors[0].error, 'Nombre de túnel no válido');
  assert.equal(errors[1].error, 'Nombre de túnel no válido');
  assert.match(errors[2].error, /no tiene contenedor/);
  assert.equal(errors[3].error, 'No se pudieron leer los logs');
  for (let i = 0; i < MAX_STREAMS_PER_SOCKET + 1; i++) s.emit('logs:subscribe', { name: `T${i}` });
  await until(() => errors.length === 5);
  assert.match(errors[4].error, /Máximo/);
  assert.equal(svc.opened, MAX_STREAMS_PER_SOCKET);
});

test('realtime: stream errors reach the client and free the slot', async (t) => {
  const svc = fakeService();
  const { connect } = await startServer(t, svc);
  const s = await connect();
  const errors = [];
  s.on('logs:error', (m) => errors.push(m));
  s.emit('logs:subscribe', { name: 'EVapi' });
  await until(() => svc.open.has('EVapi'));
  svc.open.get('EVapi').onError(new AppError('Docker no pudo seguir los logs', { status: 502, code: 'DOCKER_ERROR' }));
  await until(() => errors.length === 1);
  assert.deepEqual(errors[0], { name: 'EVapi', error: 'Docker no pudo seguir los logs', code: 'DOCKER_ERROR' });
  s.emit('logs:subscribe', { name: 'EVapi' });
  await until(() => svc.opened === 2);
});

test('realtime: tunnels:update is broadcast and the listener is removed on close', async (t) => {
  const svc = fakeService();
  const { connect, close } = await startServer(t, svc);
  assert.equal(svc.listeners.size, 1, 'one service subscription for the whole server');
  const a = await connect();
  const b = await connect();
  const got = [];
  a.on('tunnels:update', (m) => got.push(['a', m]));
  b.on('tunnels:update', (m) => got.push(['b', m]));
  for (const l of svc.listeners) l([{ name: 'EVapi', status: 'stopped' }]);
  await until(() => got.length === 2);
  assert.deepEqual(got[0][1], { tunnels: [{ name: 'EVapi', status: 'stopped' }] });
  assert.equal(svc.listeners.size, 1, 'connections do not add listeners');
  await close();
  assert.equal(svc.listeners.size, 0);
  assert.equal(svc.unsubscribed, 1);
});
