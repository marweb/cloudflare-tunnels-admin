'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { loadConfig } = require('../src/config');
const { createLogger } = require('../src/lib/logger');
const { AppError } = require('../src/middleware/errors');
const { createTunnelConfig } = require('../src/services/tunnelConfig');
const { createTunnelService } = require('../src/services/tunnelService');
const { testEnv } = require('./helpers');

const logger = createLogger({ level: 'silent' });
const UUID_NEW = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const UUID_EV = '0d4b19b3-0000-4000-8000-000000000001';

/** In-memory DockerRuntime double recording an ordered log of operations. */
function fakeRuntime(log) {
  const containers = new Map(); // name -> state
  let watcher = null;
  const rt = {
    containers,
    volumeError: null,
    createError: null,
    emit: (evt) => watcher && watcher(evt),
    watchStops: 0,
    ping: async () => true,
    resolveCredentialsVolume: async () => {
      log.push('docker.resolveVolume');
      if (rt.volumeError) throw rt.volumeError;
      return 'vol';
    },
    listManaged: async () => [...containers.values()].map((c) => ({ ...c })),
    inspect: async (name) => (containers.has(name) ? { ...containers.get(name) } : null),
    createTunnelContainer: async (name, { autoStart }) => {
      log.push(`docker.create:${name}:${autoStart}`);
      if (rt.createError) throw rt.createError;
      const s = {
        id: `id-${name}`,
        name,
        containerName: `cftunnel-${name.toLowerCase()}`,
        status: 'stopped',
        autoStart,
        startedAt: null,
        restartCount: 0,
      };
      containers.set(name, s);
      return s;
    },
    start: async (name) => {
      log.push(`docker.start:${name}`);
      req(name).status = 'running';
    },
    stop: async (name) => {
      log.push(`docker.stop:${name}`);
      req(name).status = 'stopped';
    },
    restart: async (name) => {
      log.push(`docker.restart:${name}`);
      req(name).status = 'running';
    },
    remove: async (name) => {
      log.push(`docker.remove:${name}`);
      containers.delete(name);
    },
    setAutoStart: async (name, enabled) => {
      log.push(`docker.autostart:${name}:${enabled}`);
      req(name).autoStart = enabled;
    },
    logs: async (name, { tail }) => {
      req(name);
      return `tail=${tail}`;
    },
    streamLogs: async () => () => {},
    watchEvents: (fn) => {
      watcher = fn;
      return () => {
        watcher = null;
        rt.watchStops++;
      };
    },
  };
  function req(name) {
    const c = containers.get(name);
    if (!c) throw new AppError('no desplegado', { status: 409, code: 'NOT_DEPLOYED' });
    return c;
  }
  return rt;
}

function fakeCli(log, creds) {
  const cf = new Map(); // uuid -> {id, name, connections}
  const cli = {
    cf,
    dnsFailOn: null,
    authenticated: true,
    listCalls: 0,
    version: async () => '2026.11.2',
    isAuthenticated: async () => cli.authenticated,
    listTunnels: async () => {
      cli.listCalls++;
      return [...cf.values()];
    },
    createTunnel: async (name) => {
      log.push(`cli.create:${name}`);
      cf.set(UUID_NEW, { id: UUID_NEW, name, connections: [] });
      await fs.writeFile(path.join(creds, `${UUID_NEW}.json`), '{}');
      return { uuid: UUID_NEW, credentialsFile: path.join(creds, `${UUID_NEW}.json`) };
    },
    dnsExistsOn: null,
    routeDns: async (target, hostname, opts = {}) => {
      log.push(`cli.dns:${hostname}${opts.overwrite ? ':overwrite' : ''}`);
      if (cli.dnsExistsOn === hostname) {
        if (!opts.overwrite) {
          throw new AppError(`Ya existe un registro DNS para ${hostname} que apunta a otro destino; no se sobrescribió`, {
            status: 409,
            code: 'DNS_RECORD_EXISTS',
          });
        }
        return { hostname, created: true, overwritten: true };
      }
      if (cli.dnsFailOn === hostname) {
        throw new AppError(`No se pudo crear la ruta DNS para ${hostname}: zona desconocida`, {
          status: 502,
          code: 'DNS_ROUTE_FAILED',
        });
      }
      return { hostname, created: true, overwritten: false };
    },
    deleteTunnel: async (target) => {
      log.push(`cli.delete:${target}`);
      cf.delete(target);
      return { deleted: true };
    },
    hasCredentials: async (uuid) => {
      try {
        await fs.stat(path.join(creds, `${uuid}.json`));
        return true;
      } catch {
        return false;
      }
    },
    removeCredentials: async (uuid) => {
      log.push(`cli.rmcreds:${uuid}`);
      await fs.rm(path.join(creds, `${uuid}.json`), { force: true });
    },
  };
  return cli;
}

async function setup(t, timing = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cfta-svc-'));
  const creds = await fs.mkdtemp(path.join(os.tmpdir(), 'cfta-svc-creds-'));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(creds, { recursive: true, force: true });
  });
  const config = loadConfig(testEnv({ CONFIG_DIR: dir, CREDENTIALS_DIR: creds }));
  const log = [];
  const docker = fakeRuntime(log);
  const cli = fakeCli(log, creds);
  const tunnelConfig = createTunnelConfig({ config, logger });
  const svc = createTunnelService({
    config,
    logger,
    cli,
    docker,
    tunnelConfig,
    timing: { listCacheMs: 3000, debounceMs: 20, cfTimeoutMs: 200, ...timing },
  });
  return { dir, creds, log, docker, cli, tunnelConfig, svc };
}

async function writeEvapi(dir) {
  await fs.writeFile(
    path.join(dir, 'EVapi.yml'),
    `tunnel: ${UUID_EV}\ncredentials-file: /home/appuser/.cloudflared/${UUID_EV}.json\ningress:\n  - hostname: evapi.example.com\n    service: http://localhost:8787\n  - service: http_status:404\n`,
  );
}

const ingress = [
  { hostname: 'app.example.com', service: 'http://localhost:3000' },
  { hostname: 'api.example.com', service: 'http://localhost:3001' },
];

test('service: create flow runs in order and returns the tunnel', async (t) => {
  const { svc, log, dir } = await setup(t);
  const r = await svc.createTunnel({ name: 'Nuevo', ingress, autoStart: true });
  assert.deepEqual(log, [
    'docker.resolveVolume',
    'cli.create:Nuevo',
    'cli.dns:app.example.com',
    'cli.dns:api.example.com',
    'docker.create:Nuevo:true',
    'docker.start:Nuevo',
  ]);
  assert.equal(r.tunnel.name, 'Nuevo');
  assert.equal(r.tunnel.uuid, UUID_NEW);
  assert.equal(r.tunnel.status, 'running');
  assert.equal(r.tunnel.autoStart, true);
  assert.deepEqual(r.tunnel.hostnames, ['app.example.com', 'api.example.com']);
  assert.equal(r.dns.length, 2);
  assert.ok(await fs.stat(path.join(dir, 'Nuevo.yml')));
});

test('service: autoStart false creates but does not start', async (t) => {
  const { svc, log } = await setup(t);
  const r = await svc.createTunnel({ name: 'Off', ingress, autoStart: false });
  assert.ok(log.includes('docker.create:Off:false'));
  assert.ok(!log.includes('docker.start:Off'));
  assert.equal(r.tunnel.status, 'stopped');
});

test('service: DNS failure after tunnel creation rolls back and leaves no container', async (t) => {
  const { svc, log, docker, dir, creds, cli } = await setup(t);
  cli.dnsFailOn = 'api.example.com';
  await assert.rejects(svc.createTunnel({ name: 'Roto', ingress, autoStart: true }), (err) => {
    assert.equal(err.code, 'DNS_ROUTE_FAILED');
    assert.match(err.message, /No se creó el túnel "Roto"/);
    assert.match(err.message, /api\.example\.com/);
    assert.match(err.message, /no se creó ningún contenedor/);
    assert.match(err.message, /app\.example\.com/, 'already-created route reported for manual cleanup');
    assert.deepEqual(err.details.pendingDns, ['app.example.com']);
    assert.equal(err.details.failedHostname, 'api.example.com');
    assert.equal(err.details.rolledBack, true);
    return true;
  });
  assert.ok(log.includes(`cli.delete:${UUID_NEW}`), 'tunnel deleted in Cloudflare');
  assert.ok(log.includes(`cli.rmcreds:${UUID_NEW}`));
  assert.ok(!log.some((l) => l.startsWith('docker.create')), 'no container created');
  assert.equal(docker.containers.size, 0);
  await assert.rejects(fs.stat(path.join(dir, 'Roto.yml')));
  assert.deepEqual(await fs.readdir(creds), []);
});

test('service: preflight failures never create anything in Cloudflare', async (t) => {
  const { svc, log, docker, cli, dir } = await setup(t);
  docker.volumeError = new AppError('sin volumen', { status: 500, code: 'CREDENTIALS_VOLUME_MISSING' });
  await assert.rejects(svc.createTunnel({ name: 'A', ingress }), { code: 'CREDENTIALS_VOLUME_MISSING' });
  docker.volumeError = null;
  cli.authenticated = false;
  await assert.rejects(svc.createTunnel({ name: 'A', ingress }), { code: 'NOT_AUTHENTICATED', status: 412 });
  cli.authenticated = true;
  await writeEvapi(dir);
  await assert.rejects(svc.createTunnel({ name: 'evapi', ingress }), { code: 'TUNNEL_EXISTS', status: 409 });
  cli.cf.set('x', { id: 'x', name: 'EnCloudflare', connections: [] });
  await assert.rejects(svc.createTunnel({ name: 'enCLOUDFLARE', ingress }), { code: 'TUNNEL_EXISTS' });
  await assert.rejects(svc.createTunnel({ name: 'config', ingress }), { code: 'RESERVED_NAME' });
  await assert.rejects(svc.createTunnel({ name: '../x', ingress }), { code: 'INVALID_TUNNEL_NAME' });
  await assert.rejects(svc.createTunnel({ name: 'B', ingress: [] }), { code: 'INVALID_INGRESS' });
  await assert.rejects(svc.createTunnel({ name: 'B', ingress, autoStart: 'yes' }), { status: 400 });
  assert.ok(!log.some((l) => l.startsWith('cli.create')));
});

test('service: container failure keeps the tunnel as not_deployed with a clear message', async (t) => {
  const { svc, docker, dir } = await setup(t);
  docker.createError = new AppError('Docker no pudo crear el contenedor', { status: 502, code: 'DOCKER_ERROR' });
  await assert.rejects(svc.createTunnel({ name: 'Medio', ingress }), (err) => {
    assert.equal(err.code, 'CONTAINER_CREATE_FAILED');
    assert.match(err.message, /Desplegar/);
    return true;
  });
  assert.ok(await fs.stat(path.join(dir, 'Medio.yml')));
  docker.createError = null;
  assert.equal((await svc.getTunnel('Medio')).status, 'not_deployed');
  const t2 = await svc.deploy('Medio');
  assert.equal(t2.status, 'running');
  assert.equal(t2.autoStart, true);
});

test('service: list merges YAMLs, adopted containers and Cloudflare connections, cached 3 s', async (t) => {
  const { svc, dir, docker, cli } = await setup(t);
  await writeEvapi(dir);
  await fs.writeFile(path.join(dir, 'config.yml'), `tunnel: ${UUID_EV}\ningress:\n  - service: http_status:404\n`);
  await fs.writeFile(path.join(dir, 'Broken.yml'), 'tunnel: [');
  docker.containers.set('EVapi', {
    id: 'c1',
    name: 'EVapi',
    containerName: 'cftunnel-evapi',
    status: 'running',
    autoStart: true,
    startedAt: '2026-11-30T10:00:00Z',
    restartCount: 1,
  });
  docker.containers.set('Huerfano', { id: 'c2', name: 'Huerfano', containerName: 'cftunnel-huerfano', status: 'stopped', autoStart: false, startedAt: null, restartCount: 0 });
  cli.cf.set(UUID_EV, { id: UUID_EV, name: 'EVapi', connections: [{}, {}, {}, {}] });
  const list = await svc.listTunnels();
  assert.deepEqual(
    list.map((x) => [x.name, x.status, x.autoStart, x.connections]),
    [
      ['Broken', 'error', false, null],
      ['EVapi', 'running', true, 4],
      ['Huerfano', 'stopped', false, null],
    ],
  );
  const ev = list[1];
  assert.deepEqual(ev, {
    name: 'EVapi',
    uuid: UUID_EV,
    ingress: [{ hostname: 'evapi.example.com', service: 'http://localhost:8787' }],
    hostnames: ['evapi.example.com'],
    status: 'running',
    autoStart: true,
    containerId: 'c1',
    startedAt: '2026-11-30T10:00:00Z',
    restartCount: 1,
    connections: 4,
    system: false,
  });
  const calls = cli.listCalls;
  await svc.listTunnels();
  assert.equal(cli.listCalls, calls, 'served from cache');
  await svc.stop('EVapi'); // mutation invalidates
  const after = await svc.listTunnels();
  assert.equal(after.find((x) => x.name === 'EVapi').status, 'stopped');
});

test('service: a slow Cloudflare call does not block the list', async (t) => {
  const { svc, dir, cli } = await setup(t, { cfTimeoutMs: 30 });
  await writeEvapi(dir);
  cli.listTunnels = () => new Promise(() => {});
  const started = Date.now();
  const list = await svc.listTunnels();
  assert.ok(Date.now() - started < 1000);
  assert.equal(list[0].connections, null);
  assert.equal(list[0].status, 'not_deployed');
});

test('service: deploy requires credentials; autostart requires a container', async (t) => {
  const { svc, dir, docker } = await setup(t);
  await writeEvapi(dir);
  await assert.rejects(svc.deploy('EVapi'), { code: 'CREDENTIALS_MISSING' });
  assert.equal(docker.containers.size, 0);
  await assert.rejects(svc.setAutoStart('EVapi', false), { code: 'NOT_DEPLOYED' });
  await assert.rejects(svc.start('EVapi'), { code: 'NOT_DEPLOYED' });
});

test('service: setAutoStart on a deployed tunnel', async (t) => {
  const { svc, docker, log } = await setup(t);
  await svc.createTunnel({ name: 'Auto', ingress });
  log.length = 0;
  let r = await svc.setAutoStart('Auto', false);
  assert.equal(r.autoStart, false);
  r = await svc.setAutoStart('Auto', true);
  assert.equal(r.autoStart, true);
  assert.deepEqual(log, ['docker.autostart:Auto:false', 'docker.autostart:Auto:true']);
  assert.equal(docker.containers.get('Auto').id, 'id-Auto', 'container not recreated');
  await assert.rejects(svc.setAutoStart('Auto', 'true'), { status: 400 });
});

test('service: updateIngress routes only new hostnames, rewrites YAML and restarts', async (t) => {
  const { svc, log, tunnelConfig } = await setup(t);
  await svc.createTunnel({ name: 'Edit', ingress });
  log.length = 0;
  const r = await svc.updateIngress('Edit', [
    { hostname: 'app.example.com', service: 'http://localhost:4000' },
    { hostname: 'new.example.com', service: 'http://localhost:5000' },
  ]);
  assert.deepEqual(log, ['cli.dns:new.example.com', 'docker.restart:Edit']);
  assert.deepEqual(r.pendingDns, ['api.example.com']);
  assert.deepEqual((await tunnelConfig.read('Edit')).ingress.map((x) => x.service), ['http://localhost:4000', 'http://localhost:5000']);
});

test('service: updateIngress with a DNS error keeps the old YAML', async (t) => {
  const { svc, cli, tunnelConfig, log } = await setup(t);
  await svc.createTunnel({ name: 'Edit2', ingress });
  cli.dnsFailOn = 'bad.example.com';
  log.length = 0;
  await assert.rejects(svc.updateIngress('Edit2', [{ hostname: 'bad.example.com', service: 'http://localhost:1' }]), {
    code: 'DNS_ROUTE_FAILED',
  });
  assert.deepEqual((await tunnelConfig.read('Edit2')).ingress, ingress);
  assert.ok(!log.some((l) => l.startsWith('docker.restart')));
});

test('service: delete requires an exact confirmation', async (t) => {
  const { svc, log } = await setup(t);
  await svc.createTunnel({ name: 'Borrar', ingress });
  log.length = 0;
  for (const bad of [undefined, '', 'borrar', 'Borrar ', 42]) {
    await assert.rejects(svc.deleteTunnel('Borrar', bad), { status: 400, code: 'CONFIRM_MISMATCH' });
  }
  assert.deepEqual(log, []);
});

test('service: delete removes container, Cloudflare tunnel, YAML and credentials; reports DNS', async (t) => {
  const { svc, log, dir, creds } = await setup(t);
  await svc.createTunnel({ name: 'Borrar', ingress });
  log.length = 0;
  const r = await svc.deleteTunnel('Borrar', 'Borrar');
  assert.deepEqual(log, ['docker.remove:Borrar', `cli.delete:${UUID_NEW}`, `cli.rmcreds:${UUID_NEW}`]);
  assert.deepEqual(r, { deleted: 'Borrar', pendingDns: ['app.example.com', 'api.example.com'] });
  await assert.rejects(fs.stat(path.join(dir, 'Borrar.yml')));
  assert.deepEqual(await fs.readdir(creds), []);
  await assert.rejects(svc.getTunnel('Borrar'), { status: 404 });
});

test('service: delete keeps the YAML when Cloudflare fails, so it can be retried', async (t) => {
  const { svc, cli, dir } = await setup(t);
  await svc.createTunnel({ name: 'Retry', ingress });
  cli.deleteTunnel = async () => {
    throw new AppError('Cloudflare no respondió a tiempo', { status: 504, code: 'CLOUDFLARE_TIMEOUT' });
  };
  await assert.rejects(svc.deleteTunnel('Retry', 'Retry'), { code: 'CLOUDFLARE_DELETE_FAILED' });
  assert.ok(await fs.stat(path.join(dir, 'Retry.yml')));
});

test('service: operations on the same tunnel are serialized', async (t) => {
  const { svc, docker } = await setup(t);
  await svc.createTunnel({ name: 'Mutex', ingress });
  let active = 0;
  let maxActive = 0;
  const orig = docker.restart;
  docker.restart = async (n) => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 15));
    await orig(n);
    active--;
  };
  await Promise.all([svc.restart('Mutex'), svc.restart('Mutex'), svc.restart('Mutex')]);
  assert.equal(maxActive, 1);
});

test('service: getTunnel 404, logs pass the tail, invalid names rejected', async (t) => {
  const { svc } = await setup(t);
  await assert.rejects(svc.getTunnel('NoExiste'), { status: 404, code: 'TUNNEL_NOT_FOUND' });
  await assert.rejects(svc.getTunnel('../../etc'), { status: 400 });
  await svc.createTunnel({ name: 'Logs', ingress });
  assert.equal(await svc.getLogs('Logs', 50), 'tail=50');
});

test('service: onChange debounces Docker events and stops watching when unsubscribed', async (t) => {
  const { svc, docker } = await setup(t);
  await svc.createTunnel({ name: 'Ev', ingress });
  const updates = [];
  const off = svc.onChange((tunnels) => updates.push(tunnels));
  for (let i = 0; i < 5; i++) docker.emit({ name: 'Ev', action: 'die' });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(updates.length, 1, 'debounced into one update');
  assert.equal(updates[0][0].name, 'Ev');
  off();
  assert.equal(docker.watchStops, 1);
  docker.emit({ name: 'Ev', action: 'start' });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(updates.length, 1);
});

test('service: system info reports the read-only system tunnel', async (t) => {
  const { svc, dir, cli, creds } = await setup(t);
  await fs.writeFile(path.join(creds, 'cert.pem'), 'x');
  await fs.writeFile(
    path.join(dir, 'config.yml'),
    `tunnel: ${UUID_EV}\ningress:\n  - hostname: deploy.example.com\n    service: http://localhost:3000\n  - service: http_status:404\n`,
  );
  cli.cf.set(UUID_EV, { id: UUID_EV, name: 'sistema', connections: [{}] });
  const info = await svc.getSystemInfo();
  assert.equal(info.cloudflaredVersion, '2026.11.2');
  assert.equal(info.authenticated, true);
  assert.equal(info.dockerOk, true);
  assert.deepEqual(info.systemTunnel, { name: 'sistema', hostnames: ['deploy.example.com'], running: true });
});

test('service: hostnames used by another tunnel or by the system tunnel are rejected before touching Cloudflare', async (t) => {
  const { svc, log, dir } = await setup(t);
  await writeEvapi(dir);
  await fs.writeFile(
    path.join(dir, 'config.yml'),
    'tunnel: sistema\ningress:\n  - hostname: panel.example.com\n    service: http://localhost:3000\n  - service: http_status:404\n',
  );
  await assert.rejects(
    svc.createTunnel({ name: 'Nuevo', ingress: [{ hostname: 'EVAPI.example.com', service: 'http://localhost:1' }] }),
    (err) => {
      assert.equal(err.code, 'HOSTNAME_IN_USE');
      assert.equal(err.status, 409);
      assert.match(err.message, /ya lo usa el túnel EVapi/);
      return true;
    },
  );
  await assert.rejects(
    svc.createTunnel({ name: 'Nuevo', ingress: [{ hostname: 'panel.example.com', service: 'http://localhost:1' }] }),
    (err) => {
      assert.equal(err.code, 'HOSTNAME_IN_USE');
      assert.match(err.message, /túnel del sistema/);
      return true;
    },
  );
  assert.ok(!log.some((l) => l.startsWith('cli.create') || l.startsWith('cli.dns')), log.join(','));

  // Editing: keeping its own hostnames is fine, taking the system one is not.
  await assert.rejects(
    svc.updateIngress('EVapi', [
      { hostname: 'evapi.example.com', service: 'http://localhost:8787' },
      { hostname: 'panel.example.com', service: 'http://localhost:1' },
    ]),
    { code: 'HOSTNAME_IN_USE' },
  );
  const yml = await fs.readFile(path.join(dir, 'EVapi.yml'), 'utf8');
  assert.doesNotMatch(yml, /panel\.example\.com/);
});

test('service: an existing DNS record is only overwritten with explicit overwriteDns', async (t) => {
  const { svc, log, cli } = await setup(t);
  cli.dnsExistsOn = 'api.example.com';
  await assert.rejects(svc.createTunnel({ name: 'Nuevo', ingress }), (err) => {
    assert.equal(err.code, 'DNS_RECORD_EXISTS');
    assert.equal(err.status, 409);
    assert.equal(err.details.hostname, 'api.example.com');
    assert.deepEqual(err.details.pendingDns, ['app.example.com']);
    assert.equal(err.details.rolledBack, true);
    return true;
  });
  assert.ok(log.includes(`cli.delete:${UUID_NEW}`), 'tunnel rolled back');
  await assert.rejects(svc.createTunnel({ name: 'Nuevo', ingress, overwriteDns: 'si' }), { code: 'VALIDATION_ERROR' });
  const r = await svc.createTunnel({ name: 'Nuevo', ingress, overwriteDns: true });
  assert.deepEqual(
    r.dns.map((d) => [d.hostname, d.overwritten]),
    [
      ['app.example.com', false],
      ['api.example.com', true],
    ],
  );
  assert.ok(log.includes('cli.dns:api.example.com:overwrite'));
});

test('service: updateIngress surfaces DNS_RECORD_EXISTS and accepts overwriteDns', async (t) => {
  const { svc, dir, cli } = await setup(t);
  await writeEvapi(dir);
  cli.dnsExistsOn = 'nuevo.example.com';
  const next = [
    { hostname: 'evapi.example.com', service: 'http://localhost:8787' },
    { hostname: 'nuevo.example.com', service: 'http://localhost:9000' },
  ];
  await assert.rejects(svc.updateIngress('EVapi', next), (err) => {
    assert.equal(err.code, 'DNS_RECORD_EXISTS');
    assert.equal(err.status, 409);
    return true;
  });
  const r = await svc.updateIngress('EVapi', next, { overwriteDns: true });
  assert.equal(r.dns[0].overwritten, true);
});

test('service: invalidate() discards an in-flight list so stale state is never cached or broadcast', async (t) => {
  const { svc, docker, cli, dir } = await setup(t, { cfTimeoutMs: 2000 });
  await writeEvapi(dir);
  docker.containers.set('EVapi', {
    id: 'id-EVapi',
    name: 'EVapi',
    containerName: 'cftunnel-evapi',
    status: 'running',
    autoStart: true,
    startedAt: null,
    restartCount: 0,
  });
  // Slow Cloudflare call keeps the first list in flight.
  let release;
  const gate = new Promise((r) => (release = r));
  const origList = cli.listTunnels;
  cli.listTunnels = async () => {
    await gate;
    return origList();
  };
  const stale = svc.listTunnels();
  await new Promise((r) => setImmediate(r));
  // A mutation happens while the list is in flight.
  cli.listTunnels = origList;
  await svc.stop('EVapi');
  const fresh = await svc.listTunnels();
  assert.equal(fresh.find((x) => x.name === 'EVapi').status, 'stopped');
  release();
  const old = await stale;
  assert.equal(old.find((x) => x.name === 'EVapi').status, 'running', 'the old promise resolves with old data');
  // ...but it must not have replaced the cache.
  const cached = await svc.listTunnels();
  assert.equal(cached.find((x) => x.name === 'EVapi').status, 'stopped');
});
