'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { makeApp, login, request } = require('./helpers');
const { AppError } = require('../src/middleware/errors');

const TUNNEL = {
  name: 'EVapi',
  uuid: '0d4b19b3-0000-4000-8000-000000000001',
  ingress: [{ hostname: 'evapi.example.com', service: 'http://localhost:8787' }],
  hostnames: ['evapi.example.com'],
  status: 'running',
  autoStart: true,
  containerId: 'c1',
  startedAt: null,
  restartCount: 0,
  connections: 4,
  system: false,
};

function fakeService() {
  const calls = [];
  const rec = (name, result) => async (...args) => {
    calls.push([name, ...args]);
    if (typeof result === 'function') return result(...args);
    return result;
  };
  return {
    calls,
    getSystemInfo: rec('getSystemInfo', {
      panelVersion: '2.0.0',
      cloudflaredVersion: '2026.11.2',
      image: 'cloudflare/cloudflared:2026.11.2',
      authenticated: true,
      dockerOk: true,
      systemTunnel: null,
    }),
    listTunnels: rec('listTunnels', [TUNNEL]),
    getTunnel: rec('getTunnel', (name) => {
      if (name !== 'EVapi') throw new AppError(`No existe el túnel "${name}"`, { status: 404, code: 'TUNNEL_NOT_FOUND' });
      return TUNNEL;
    }),
    createTunnel: rec('createTunnel', { tunnel: TUNNEL, dns: [] }),
    updateIngress: rec('updateIngress', { tunnel: TUNNEL, dns: [], pendingDns: [] }),
    start: rec('start', TUNNEL),
    stop: rec('stop', TUNNEL),
    restart: rec('restart', TUNNEL),
    setAutoStart: rec('setAutoStart', TUNNEL),
    deploy: rec('deploy', TUNNEL),
    deleteTunnel: rec('deleteTunnel', { deleted: 'EVapi', pendingDns: ['evapi.example.com'] }),
    getLogs: rec('getLogs', 'linea\n'),
  };
}

async function authed() {
  const svc = fakeService();
  const { app } = makeApp({ tunnelService: svc });
  const agent = request.agent(app);
  const { csrfToken } = await login(agent);
  const send = (method, url, body) => {
    const r = agent[method](url).set('X-CSRF-Token', csrfToken);
    return body === undefined ? r : r.send(body);
  };
  return { svc, app, agent, send };
}

const ingress = [{ hostname: 'App.Example.com', service: 'http://localhost:3000' }];

test('api: every tunnel route requires a session (401 JSON)', async () => {
  const { app } = makeApp({ tunnelService: fakeService() });
  for (const [m, url] of [
    ['get', '/api/system'],
    ['get', '/api/tunnels'],
    ['get', '/api/tunnels/EVapi'],
    ['get', '/api/tunnels/EVapi/logs'],
  ]) {
    const r = await request(app)[m](url).expect(401);
    assert.equal(r.body.success, false);
  }
  await request(app).get('/api/health').expect(200, { ok: true });
});

test('api: GET system/tunnels/tunnel use the success envelope', async () => {
  const { agent } = await authed();
  const sys = await agent.get('/api/system').expect(200);
  assert.equal(sys.body.success, true);
  assert.equal(sys.body.cloudflaredVersion, '2026.11.2');
  assert.equal(sys.headers['cache-control'], 'no-store');
  const list = await agent.get('/api/tunnels').expect(200);
  assert.deepEqual(list.body, { success: true, tunnels: [TUNNEL] });
  const one = await agent.get('/api/tunnels/EVapi').expect(200);
  assert.deepEqual(one.body, { success: true, tunnel: TUNNEL });
  const missing = await agent.get('/api/tunnels/Otro').expect(404);
  assert.deepEqual(missing.body, { success: false, error: 'No existe el túnel "Otro"', code: 'TUNNEL_NOT_FOUND' });
});

test('api: invalid :name is rejected before reaching the service', async () => {
  const { agent, send, svc } = await authed();
  for (const bad of ['..%2F..%2Fetc', '-rf', '%24(id)', 'a%20b', 'x'.repeat(64)]) {
    const r = await agent.get(`/api/tunnels/${bad}`).expect(400);
    assert.equal(r.body.code, 'INVALID_TUNNEL_NAME');
  }
  await send('post', '/api/tunnels/..%2Fx/start').expect(400);
  assert.equal(svc.calls.length, 0);
});

test('api: POST /api/tunnels validates and normalizes input', async () => {
  const { send, svc } = await authed();
  const r = await send('post', '/api/tunnels', { name: 'Nuevo', ingress }).expect(201);
  assert.equal(r.body.success, true);
  assert.deepEqual(svc.calls[0], [
    'createTunnel',
    { name: 'Nuevo', ingress: [{ hostname: 'app.example.com', service: 'http://localhost:3000' }], autoStart: true, overwriteDns: false },
  ]);
  const cases = [
    [{ name: 'bad name', ingress }, 'INVALID_TUNNEL_NAME'],
    [{ name: 'Ok', ingress: [] }, 'INVALID_INGRESS'],
    [{ name: 'Ok', ingress: [{ hostname: 'a.b.com', service: 'bash -c id' }] }, 'INVALID_INGRESS'],
    [{ name: 'Ok', ingress, autoStart: 'si' }, 'VALIDATION_ERROR'],
    [{ name: 'Ok', ingress, overwriteDns: 'yes' }, 'VALIDATION_ERROR'],
    [[1, 2], 'VALIDATION_ERROR'],
  ];
  for (const [body, code] of cases) {
    const e = await send('post', '/api/tunnels', body).expect(400);
    assert.equal(e.body.success, false);
    assert.equal(e.body.code, code, JSON.stringify(body));
    assert.match(e.body.error, /[a-záéíóúñ]/i);
  }
  assert.equal(svc.calls.length, 1);
});

test('api: CSRF is required for mutations', async () => {
  const { agent, svc } = await authed();
  await agent.post('/api/tunnels/EVapi/stop').expect(403);
  await agent.delete('/api/tunnels/EVapi').send({ confirm: 'EVapi' }).expect(403);
  assert.equal(svc.calls.length, 0);
});

test('api: lifecycle, autostart, deploy and ingress routes', async () => {
  const { send, svc } = await authed();
  for (const a of ['start', 'stop', 'restart', 'deploy']) {
    const r = await send('post', `/api/tunnels/EVapi/${a}`).expect(200);
    assert.deepEqual(r.body, { success: true, tunnel: TUNNEL });
  }
  await send('post', '/api/tunnels/EVapi/autostart', { enabled: false }).expect(200);
  for (const bad of [{}, { enabled: 'false' }, { enabled: 1 }]) {
    const r = await send('post', '/api/tunnels/EVapi/autostart', bad).expect(400);
    assert.equal(r.body.code, 'VALIDATION_ERROR');
  }
  await send('put', '/api/tunnels/EVapi/ingress', { ingress }).expect(200);
  await send('put', '/api/tunnels/EVapi/ingress', { ingress: 'x' }).expect(400);
  assert.deepEqual(
    svc.calls.map((c) => c[0]),
    ['start', 'stop', 'restart', 'deploy', 'setAutoStart', 'updateIngress'],
  );
  assert.deepEqual(svc.calls[4], ['setAutoStart', 'EVapi', false]);
});

test('api: DELETE with a mismatched confirmation -> 400, nothing deleted', async () => {
  const { send, svc } = await authed();
  for (const body of [{}, { confirm: 'evapi' }, { confirm: 'EVapi ' }, { confirm: ['EVapi'] }]) {
    const r = await send('delete', '/api/tunnels/EVapi', body).expect(400);
    assert.equal(r.body.code, 'CONFIRM_MISMATCH');
    assert.match(r.body.error, /escribe exactamente el nombre/);
  }
  assert.equal(svc.calls.length, 0);
  const ok = await send('delete', '/api/tunnels/EVapi', { confirm: 'EVapi' }).expect(200);
  assert.deepEqual(ok.body, { success: true, deleted: 'EVapi', pendingDns: ['evapi.example.com'] });
});

test('api: logs clamp the line count', async () => {
  const { agent, svc } = await authed();
  const r = await agent.get('/api/tunnels/EVapi/logs?lines=999999').expect(200);
  assert.deepEqual(r.body, { success: true, logs: 'linea\n' });
  await agent.get('/api/tunnels/EVapi/logs').expect(200);
  await agent.get('/api/tunnels/EVapi/logs?lines=abc').expect(200);
  assert.deepEqual(
    svc.calls.map((c) => c[2]),
    [2000, 200, 200],
  );
});

test('api: service errors keep their code and details; unknown errors are hidden', async () => {
  const svc = fakeService();
  svc.createTunnel = async () => {
    throw new AppError('No se creó el túnel "X": fallo DNS.', {
      status: 502,
      code: 'DNS_ROUTE_FAILED',
      details: { pendingDns: ['a.example.com'] },
    });
  };
  svc.stop = async () => {
    throw new Error('EACCES /var/run/docker.sock internal');
  };
  const { app } = makeApp({ tunnelService: svc });
  const agent = request.agent(app);
  const { csrfToken } = await login(agent);
  const r = await agent.post('/api/tunnels').set('X-CSRF-Token', csrfToken).send({ name: 'X', ingress }).expect(502);
  assert.deepEqual(r.body, {
    success: false,
    error: 'No se creó el túnel "X": fallo DNS.',
    code: 'DNS_ROUTE_FAILED',
    pendingDns: ['a.example.com'],
  });
  const h = await agent.post('/api/tunnels/X/stop').set('X-CSRF-Token', csrfToken).expect(500);
  assert.deepEqual(h.body, { success: false, error: 'Error interno del servidor', code: 'INTERNAL_ERROR' });
});

test('api: without a tunnel service the routes answer 503', async () => {
  const { app } = makeApp();
  const agent = request.agent(app);
  await login(agent);
  const r = await agent.get('/api/tunnels').expect(503);
  assert.equal(r.body.code, 'SERVICE_UNAVAILABLE');
});
