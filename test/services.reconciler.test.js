'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { loadConfig } = require('../src/config');
const { createLogger } = require('../src/lib/logger');
const { createTunnelConfig } = require('../src/services/tunnelConfig');
const { createDockerRuntime } = require('../src/services/dockerRuntime');
const { createReconciler } = require('../src/services/reconciler');
const { testEnv } = require('./helpers');

const logger = createLogger({ level: 'silent' });
const PROD = ['BLExample', 'EVapi', 'workflowAV', 'ChatWoot', 'openClaw'];
const uuidFor = (i) => `0000000${i}-0000-4000-8000-00000000000${i}`;

/** dockerode double holding the 5 production containers exactly as they exist. */
function prodDockerode(names) {
  const containers = new Map();
  const calls = [];
  for (const [i, name] of names.entries()) {
    containers.set(`id${i}`, {
      Id: `id${i}`,
      Name: `/cftunnel-${name.toLowerCase()}`,
      Config: { Labels: { 'cf-tunnels-admin.managed': 'true', 'cf-tunnels-admin.tunnel': name } },
      State: { Status: 'running', Running: true, StartedAt: '2026-11-30T10:00:00Z' },
      HostConfig: { RestartPolicy: { Name: 'unless-stopped' }, NetworkMode: 'host' },
      RestartCount: 0,
    });
  }
  const notFound = () => Object.assign(new Error('no such container'), { statusCode: 404 });
  const find = (k) => containers.get(k) || [...containers.values()].find((c) => c.Name === `/${k}`);
  const docker = {
    calls,
    containers,
    ping: async () => 'OK',
    listContainers: async () => [...containers.values()].map((c) => ({ Id: c.Id })),
    getContainer: (k) => {
      const track = (op) => async (...a) => {
        calls.push([op, k, ...a]);
        if (op === 'start') find(k).State.Running = true;
      };
      return {
        inspect: async () => {
          const c = find(k);
          if (!c) throw notFound();
          return structuredClone(c);
        },
        start: track('start'),
        stop: track('stop'),
        restart: track('restart'),
        remove: track('remove'),
        update: track('update'),
      };
    },
    getImage: () => ({ inspect: async () => ({}) }),
    createContainer: async (spec) => {
      calls.push(['createContainer', spec.name]);
      const id = `new-${spec.name}`;
      containers.set(id, {
        Id: id,
        Name: `/${spec.name}`,
        Config: { Labels: spec.Labels },
        State: { Status: 'created', Running: false, StartedAt: '0001-01-01T00:00:00Z' },
        HostConfig: spec.HostConfig,
        RestartCount: 0,
      });
      return docker.getContainer(id);
    },
  };
  return docker;
}

async function setup(t, { containers = PROD, state } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cfta-rec-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  for (const [i, name] of PROD.entries()) {
    await fs.writeFile(
      path.join(dir, `${name}.yml`),
      `tunnel: ${uuidFor(i)}\ncredentials-file: /home/appuser/.cloudflared/${uuidFor(i)}.json\ningress:\n  - hostname: ${name.toLowerCase()}.example.com\n    service: http://localhost:80${i}0\n  - service: http_status:404\n`,
    );
  }
  await fs.writeFile(path.join(dir, 'config.yml'), `tunnel: ${uuidFor(9)}\ningress:\n  - service: http_status:404\n`);
  const st = state || Object.fromEntries(PROD.map((n) => [n, { enabled: true, autoRestart: true }]));
  await fs.writeFile(path.join(dir, 'tunnel-state.json'), JSON.stringify(st));
  const config = loadConfig(testEnv({ CONFIG_DIR: dir, CREDENTIALS_VOLUME: 'proj_cloudflared_credentials' }));
  const dockerode = prodDockerode(containers);
  const docker = createDockerRuntime({ config, logger, docker: dockerode });
  const tunnelConfig = createTunnelConfig({ config, logger });
  const reconciler = createReconciler({ config, logger, docker, tunnelConfig });
  return { dir, dockerode, reconciler };
}

test('reconciler: adopts the 5 production containers without touching them', async (t) => {
  const { reconciler, dockerode } = await setup(t);
  const report = await reconciler.run();
  assert.deepEqual([...report.adopted].sort(), [...PROD].sort());
  assert.deepEqual(report.created, []);
  assert.deepEqual(report.errors, []);
  assert.deepEqual(dockerode.calls, [], 'no create/start/stop/restart/update/remove');
});

test('reconciler: creates and starts only enabled YAMLs without a container', async (t) => {
  const { reconciler, dockerode } = await setup(t, {
    containers: ['BLExample', 'EVapi', 'workflowAV'],
    state: { ChatWoot: { enabled: true }, openClaw: { enabled: false } },
  });
  const report = await reconciler.run();
  assert.deepEqual(report.created, ['ChatWoot']);
  assert.deepEqual(report.skipped, ['openClaw']);
  assert.deepEqual(
    dockerode.calls.map((c) => c.slice(0, 2)),
    [
      ['createContainer', 'cftunnel-chatwoot'],
      ['start', 'new-cftunnel-chatwoot'],
    ],
  );
  const created = [...dockerode.containers.values()].find((c) => c.Name === '/cftunnel-chatwoot');
  assert.equal(created.HostConfig.RestartPolicy.Name, 'unless-stopped');
});

test('reconciler: idempotent — a second run changes nothing', async (t) => {
  const { reconciler, dockerode } = await setup(t, { containers: ['EVapi'] });
  const first = await reconciler.run();
  assert.equal(first.created.length, 4);
  const n = dockerode.calls.length;
  const second = await reconciler.run();
  assert.deepEqual(second.created, []);
  assert.equal(second.adopted.length, 5);
  assert.equal(dockerode.calls.length, n);
});

test('reconciler: concurrent runs share one execution', async (t) => {
  const { reconciler, dockerode } = await setup(t, { containers: [] });
  const [a, b] = await Promise.all([reconciler.run(), reconciler.run()]);
  assert.equal(a, b);
  assert.equal(dockerode.calls.filter((c) => c[0] === 'createContainer').length, 5);
});

test('reconciler: one failure does not abort the others; broken YAML is never deployed', async (t) => {
  const { reconciler, dir, dockerode } = await setup(t, { containers: [] });
  await fs.writeFile(path.join(dir, 'EVapi.yml'), 'tunnel: [');
  const report = await reconciler.run();
  assert.equal(report.created.length, 4);
  assert.deepEqual(report.errors.map((e) => e.name), ['EVapi']);
  assert.ok(!dockerode.calls.some((c) => c[1] === 'cftunnel-evapi'));
});

test('reconciler: Docker unavailable -> warns and returns', async () => {
  const reconciler = createReconciler({
    config: {},
    logger,
    docker: { ping: async () => false },
    tunnelConfig: {},
  });
  const r = await reconciler.run();
  assert.deepEqual(r.created, []);
  assert.equal(r.errors.length, 1);
});
