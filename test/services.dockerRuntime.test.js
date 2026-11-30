'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const { loadConfig } = require('../src/config');
const { createLogger } = require('../src/lib/logger');
const {
  createDockerRuntime,
  demuxBuffer,
  createDemuxer,
  createLineSplitter,
  mapStatus,
  TUNNEL_CMD,
} = require('../src/services/dockerRuntime');
const { testEnv } = require('./helpers');

const logger = createLogger({ level: 'silent' });
const httpErr = (statusCode, msg = 'err') => Object.assign(new Error(msg), { statusCode });

function frame(type, text) {
  const payload = Buffer.from(text, 'utf8');
  const h = Buffer.alloc(8);
  h[0] = type;
  h.writeUInt32BE(payload.length, 4);
  return Buffer.concat([h, payload]);
}

/** Minimal in-memory dockerode double. */
function fakeDocker(opts = {}) {
  const containers = new Map(); // id -> info
  const calls = [];
  let seq = 0;
  const images = new Set(opts.images || ['cloudflare/cloudflared:2026.11.2']);
  const eventStreams = [];
  const logStreams = [];

  function add(info) {
    const id = info.Id || `id${++seq}`;
    const full = {
      Id: id,
      Name: `/${info.name}`,
      Config: { Labels: info.labels || {}, Image: info.image, Cmd: info.cmd, User: info.user },
      State: info.state || { Status: 'running', Running: true, StartedAt: '2026-11-30T10:00:00Z', ExitCode: 0 },
      HostConfig: info.hostConfig || { RestartPolicy: { Name: 'unless-stopped' }, NetworkMode: 'host' },
      RestartCount: info.restartCount || 0,
      Mounts: info.mounts || [],
    };
    containers.set(id, full);
    return full;
  }
  const find = (idOrName) =>
    containers.get(idOrName) || [...containers.values()].find((c) => c.Name === `/${idOrName}`) || null;

  const docker = {
    calls,
    containers,
    add,
    eventStreams,
    logStreams,
    ping: async () => {
      if (opts.down) throw Object.assign(new Error('connect ENOENT'), { code: 'ENOENT' });
      return 'OK';
    },
    listContainers: async (q) => {
      calls.push(['listContainers', q]);
      const [k, v] = q.filters.label[0].split('=');
      return [...containers.values()].filter((c) => c.Config.Labels[k] === v).map((c) => ({ Id: c.Id }));
    },
    getContainer: (idOrName) => ({
      inspect: async () => {
        const c = find(idOrName);
        if (!c) throw httpErr(404, 'no such container');
        return structuredClone(c);
      },
      start: async () => {
        calls.push(['start', idOrName]);
        const c = find(idOrName);
        if (c.State.Running) throw httpErr(304);
        c.State = { ...c.State, Status: 'running', Running: true };
      },
      stop: async (o) => {
        calls.push(['stop', idOrName, o]);
        const c = find(idOrName);
        if (!c.State.Running) throw httpErr(304);
        c.State = { ...c.State, Status: 'exited', Running: false, ExitCode: 0 };
      },
      restart: async () => calls.push(['restart', idOrName]),
      remove: async (o) => {
        calls.push(['remove', idOrName, o]);
        containers.delete(find(idOrName).Id);
      },
      update: async (u) => {
        calls.push(['update', idOrName, u]);
        find(idOrName).HostConfig.RestartPolicy = u.RestartPolicy;
      },
      logs: async (o) => {
        calls.push(['logs', idOrName, o]);
        if (o.follow) {
          const s = new PassThrough();
          logStreams.push(s);
          return s;
        }
        return Buffer.concat([frame(1, 'linea 1\n'), frame(2, 'error 2\n')]);
      },
    }),
    getImage: (name) => ({
      inspect: async () => {
        if (!images.has(name)) throw httpErr(404);
        return {};
      },
    }),
    pull: (name, cb) => {
      calls.push(['pull', name]);
      images.add(name);
      cb(null, new PassThrough());
    },
    modem: { followProgress: (stream, done) => done(null) },
    createContainer: async (spec) => {
      calls.push(['createContainer', spec]);
      const c = add({
        name: spec.name,
        labels: spec.Labels,
        image: spec.Image,
        cmd: spec.Cmd,
        user: spec.User,
        state: { Status: 'created', Running: false, StartedAt: '0001-01-01T00:00:00Z', ExitCode: 0 },
        hostConfig: structuredClone(spec.HostConfig),
      });
      return docker.getContainer(c.Id);
    },
    getEvents: async (q) => {
      calls.push(['getEvents', q]);
      const s = new PassThrough();
      eventStreams.push(s);
      return s;
    },
  };
  return docker;
}

const MANAGED = (name) => ({ 'cf-tunnels-admin.managed': 'true', 'cf-tunnels-admin.tunnel': name });

function setup(env = {}, dockerOpts = {}) {
  const config = loadConfig(testEnv({ CONFIG_DIR: '/etc/cloudflared', ...env }));
  const docker = fakeDocker(dockerOpts);
  const rt = createDockerRuntime({ config, logger, docker, reconnectMs: 10 });
  return { config, docker, rt };
}

test('docker: creates the container with the exact production spec', async () => {
  const { docker, rt } = setup({ CREDENTIALS_VOLUME: 'proj_cloudflared_credentials' });
  const state = await rt.createTunnelContainer('EVapi', { autoStart: true });
  const spec = docker.calls.find((c) => c[0] === 'createContainer')[1];
  assert.deepEqual(spec, {
    name: 'cftunnel-evapi',
    Image: 'cloudflare/cloudflared:2026.11.2',
    Cmd: ['tunnel', '--no-autoupdate', '--config', '/etc/cloudflared/config.yml', 'run'],
    User: '1000:1000',
    Labels: { 'cf-tunnels-admin.managed': 'true', 'cf-tunnels-admin.tunnel': 'EVapi' },
    HostConfig: {
      NetworkMode: 'host',
      RestartPolicy: { Name: 'unless-stopped', MaximumRetryCount: 0 },
      Mounts: [
        { Type: 'bind', Source: '/etc/cloudflared/EVapi.yml', Target: '/etc/cloudflared/config.yml', ReadOnly: true },
        { Type: 'volume', Source: 'proj_cloudflared_credentials', Target: '/home/appuser/.cloudflared', ReadOnly: true },
      ],
    },
  });
  assert.deepEqual(TUNNEL_CMD, spec.Cmd);
  assert.equal(state.name, 'EVapi');
  assert.equal(state.autoStart, true);
  assert.equal(state.status, 'stopped');
  assert.equal(state.startedAt, null);
  assert.ok(!docker.calls.some((c) => c[0] === 'start'), 'create does not start');
});

test('docker: autoStart false -> RestartPolicy no; pulls the image when missing', async () => {
  const { docker, rt } = setup({ CREDENTIALS_VOLUME: 'v' }, { images: [] });
  await rt.createTunnelContainer('Off', { autoStart: false });
  assert.ok(docker.calls.some((c) => c[0] === 'pull'));
  const spec = docker.calls.find((c) => c[0] === 'createContainer')[1];
  assert.deepEqual(spec.HostConfig.RestartPolicy, { Name: 'no', MaximumRetryCount: 0 });
});

test('docker: credentials volume is autodetected from the panel container', async () => {
  const { docker, rt } = setup({ CREDENTIALS_DIR: '/home/appuser/.cloudflared' });
  docker.add({
    name: 'cloudflare-tunnel-admin',
    mounts: [
      { Type: 'bind', Source: '/etc/cloudflared', Destination: '/etc/cloudflared' },
      { Type: 'volume', Name: 'dokploy_cloudflared_credentials', Destination: '/home/appuser/.cloudflared' },
    ],
  });
  assert.equal(await rt.resolveCredentialsVolume(), 'dokploy_cloudflared_credentials');
});

test('docker: clear error when no credentials volume can be found', async () => {
  const { docker, rt } = setup();
  await assert.rejects(rt.resolveCredentialsVolume(), { code: 'CREDENTIALS_VOLUME_MISSING' });
  await assert.rejects(rt.createTunnelContainer('X', { autoStart: true }), { code: 'CREDENTIALS_VOLUME_MISSING' });
  assert.ok(!docker.calls.some((c) => c[0] === 'createContainer'));
});

test('docker: lists only managed containers with mapped state', async () => {
  const { docker, rt } = setup();
  docker.add({ name: 'cftunnel-evapi', labels: MANAGED('EVapi'), restartCount: 2 });
  docker.add({
    name: 'cftunnel-off',
    labels: MANAGED('Off'),
    state: { Status: 'exited', Running: false, ExitCode: 0, StartedAt: '2026-01-01T00:00:00Z' },
    hostConfig: { RestartPolicy: { Name: 'no' } },
  });
  docker.add({ name: 'postgres', labels: {} });
  const list = await rt.listManaged();
  assert.deepEqual(
    list.map((c) => [c.name, c.containerName, c.status, c.autoStart, c.restartCount]),
    [
      ['EVapi', 'cftunnel-evapi', 'running', true, 2],
      ['Off', 'cftunnel-off', 'stopped', false, 0],
    ],
  );
});

test('docker: never touches unmanaged or foreign containers', async () => {
  const { docker, rt } = setup();
  docker.add({ name: 'cftunnel-intruder', labels: {} });
  docker.add({ name: 'cftunnel-evapi', labels: MANAGED('EVapi') });
  await assert.rejects(rt.stop('Intruder'), { code: 'CONTAINER_NOT_MANAGED' });
  await assert.rejects(rt.remove('Intruder'), { code: 'CONTAINER_NOT_MANAGED' });
  await assert.rejects(rt.stop('evapi'), { code: 'CONTAINER_NAME_CONFLICT' });
  assert.ok(!docker.calls.some((c) => ['stop', 'remove'].includes(c[0])));
  assert.equal(await rt.inspect('Missing'), null);
  await assert.rejects(rt.start('Missing'), { code: 'NOT_DEPLOYED', status: 409 });
});

test('docker: start/stop are idempotent (304 ignored), restart and remove', async () => {
  const { docker, rt } = setup();
  docker.add({ name: 'cftunnel-evapi', labels: MANAGED('EVapi') });
  await rt.start('EVapi');
  await rt.stop('EVapi');
  await rt.stop('EVapi');
  await rt.restart('EVapi');
  assert.equal((await rt.inspect('EVapi')).status, 'stopped');
  await rt.remove('EVapi');
  assert.equal(await rt.inspect('EVapi'), null);
  await rt.remove('EVapi'); // no-op
});

test('docker: setAutoStart updates the restart policy without recreating', async () => {
  const { docker, rt } = setup();
  const c = docker.add({ name: 'cftunnel-evapi', labels: MANAGED('EVapi') });
  await rt.setAutoStart('EVapi', false);
  assert.equal((await rt.inspect('EVapi')).autoStart, false);
  await rt.setAutoStart('EVapi', true);
  assert.equal((await rt.inspect('EVapi')).autoStart, true);
  assert.deepEqual(
    docker.calls.filter((x) => x[0] === 'update').map((x) => x[2]),
    [{ RestartPolicy: { Name: 'no', MaximumRetryCount: 0 } }, { RestartPolicy: { Name: 'unless-stopped', MaximumRetryCount: 0 } }],
  );
  assert.ok(!docker.calls.some((x) => ['createContainer', 'remove'].includes(x[0])));
  assert.ok(docker.containers.has(c.Id), 'same container id');
  await assert.rejects(rt.setAutoStart('EVapi', 'yes'), { status: 400 });
});

test('docker: logs are demultiplexed and tail is clamped', async () => {
  const { docker, rt } = setup();
  docker.add({ name: 'cftunnel-evapi', labels: MANAGED('EVapi') });
  assert.equal(await rt.logs('EVapi', { tail: 99999 }), 'linea 1\nerror 2\n');
  assert.equal(docker.calls.find((c) => c[0] === 'logs')[2].tail, 2000);
});

test('docker: streamLogs emits lines across frame boundaries and stops cleanly', async () => {
  const { docker, rt } = setup();
  docker.add({ name: 'cftunnel-evapi', labels: MANAGED('EVapi') });
  const lines = [];
  const stop = await rt.streamLogs('EVapi', { tail: 10 }, (l) => lines.push(l), assert.fail);
  const s = docker.logStreams[0];
  const buf = Buffer.concat([frame(1, 'hola\nmun'), frame(2, 'do\n')]);
  s.write(buf.subarray(0, 5));
  s.write(buf.subarray(5));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(lines, ['hola', 'mundo']);
  stop();
  assert.equal(s.destroyed, true);
  assert.equal(s.listenerCount('data'), 0);
});

test('docker: streamLogs reports the end of the stream (container stopped)', async () => {
  const { docker, rt } = setup();
  docker.add({ name: 'cftunnel-evapi', labels: MANAGED('EVapi') });
  const lines = [];
  let ended = 0;
  await rt.streamLogs('EVapi', { tail: 10 }, (l) => lines.push(l), assert.fail, () => ended++);
  const s = docker.logStreams[0];
  s.write(frame(1, 'adiós'));
  s.end();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(lines, ['adiós'], 'partial line flushed before the end');
  assert.equal(ended, 1, 'onEnd called exactly once (end + close)');

  // Without onEnd, the caller gets a LOGS_ENDED error instead of a silent dead stream.
  const errors = [];
  await rt.streamLogs('EVapi', { tail: 10 }, () => {}, (e) => errors.push(e));
  docker.logStreams[1].end();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, 'LOGS_ENDED');
  assert.match(errors[0].message, /se detuvo/);
});

test('docker: watchEvents parses events, reconnects and stops', async () => {
  const { docker, rt } = setup();
  const events = [];
  const stop = rt.watchEvents((e) => events.push(e));
  await new Promise((r) => setTimeout(r, 5));
  const q = docker.calls.find((c) => c[0] === 'getEvents')[1];
  assert.deepEqual(q.filters.label, ['cf-tunnels-admin.managed=true']);
  const s = docker.eventStreams[0];
  s.write(JSON.stringify({ Action: 'die', Actor: { Attributes: { 'cf-tunnels-admin.tunnel': 'EVapi' } } }) + '\n{bad json\n');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(events, [{ name: 'EVapi', action: 'die' }]);
  s.end();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(docker.eventStreams.length, 2, 'reconnected once');
  stop();
  assert.equal(docker.eventStreams[1].destroyed, true);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(docker.eventStreams.length, 2, 'no reconnect after stop');
});

test('docker: ping is false when the socket is missing', async () => {
  const { rt } = setup({}, { down: true });
  assert.equal(await rt.ping(), false);
});

test('docker helpers: demux, raw TTY, line splitter, status map', () => {
  assert.equal(demuxBuffer(Buffer.concat([frame(1, 'a\n'), frame(2, 'b\n')])), 'a\nb\n');
  assert.equal(demuxBuffer(Buffer.from('plain text output\n')), 'plain text output\n');
  const got = [];
  const d = createDemuxer((s) => got.push(s));
  d(Buffer.from('xy'));
  d(Buffer.from('z raw stream'));
  assert.equal(got.join(''), 'xyz raw stream');
  const lines = [];
  const sp = createLineSplitter((l) => lines.push(l));
  sp('a\r\nb');
  sp('\n\nc');
  sp.flush();
  assert.deepEqual(lines, ['a', 'b', 'c']);
  assert.equal(mapStatus({ Status: 'running' }), 'running');
  assert.equal(mapStatus({ Status: 'restarting' }), 'restarting');
  assert.equal(mapStatus({ Status: 'exited', ExitCode: 0 }), 'stopped');
  assert.equal(mapStatus({ Status: 'exited', ExitCode: 1 }), 'error');
  assert.equal(mapStatus({ Status: 'dead' }), 'error');
  assert.equal(mapStatus({ Status: 'created' }), 'stopped');
});
