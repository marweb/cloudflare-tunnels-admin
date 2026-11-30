'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const YAML = require('yaml');
const { loadConfig } = require('../src/config');
const { createLogger } = require('../src/lib/logger');
const { createTunnelConfig } = require('../src/services/tunnelConfig');
const { testEnv } = require('./helpers');

const UUID = '0d4b19b3-0000-4000-8000-000000000001';
const PROD_YAML = `tunnel: ${UUID}
credentials-file: /home/appuser/.cloudflared/${UUID}.json
ingress:
  - hostname: evapi.example.com
    service: http://localhost:8787
  - service: http_status:404
`;

async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cfta-conf-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const config = loadConfig(testEnv({ CONFIG_DIR: dir }));
  const store = createTunnelConfig({ config, logger: createLogger({ level: 'silent' }) });
  return { dir, store };
}

test('tunnelConfig: lists managed YAMLs only', async (t) => {
  const { dir, store } = await setup(t);
  await fs.writeFile(path.join(dir, 'EVapi.yml'), PROD_YAML);
  await fs.writeFile(path.join(dir, 'BLExample.yml'), PROD_YAML);
  await fs.writeFile(path.join(dir, 'config.yml'), PROD_YAML);
  await fs.writeFile(path.join(dir, 'tunnel-state.json'), '{}');
  await fs.writeFile(path.join(dir, 'notes.txt'), 'x');
  await fs.writeFile(path.join(dir, 'bad name.yml'), 'x');
  await fs.writeFile(path.join(dir, '.EVapi.yml.tmp-abc'), 'x');
  assert.deepEqual(await store.listNames(), ['BLExample', 'EVapi']);
});

test('tunnelConfig: reads the production YAML format', async (t) => {
  const { dir, store } = await setup(t);
  await fs.writeFile(path.join(dir, 'EVapi.yml'), PROD_YAML);
  const f = await store.read('EVapi');
  assert.equal(f.uuid, UUID);
  assert.deepEqual(f.ingress, [{ hostname: 'evapi.example.com', service: 'http://localhost:8787' }]);
  assert.equal(f.path, path.join(dir, 'EVapi.yml'));
  assert.equal(await store.exists('EVapi'), true);
  assert.equal(await store.exists('Nope'), false);
  await assert.rejects(store.read('Nope'), { status: 404, code: 'TUNNEL_NOT_FOUND' });
});

test('tunnelConfig: path traversal and the system config are rejected', async (t) => {
  const { store } = await setup(t);
  for (const bad of ['../etc/passwd', '..', 'a/b', '', '.hidden', 'x\0y', 'a'.repeat(70)]) {
    assert.throws(() => store.pathFor(bad), { status: 400 }, bad);
    await assert.rejects(store.read(bad), { status: 400 });
    await assert.rejects(store.write(bad, { uuid: UUID, ingress: [{ hostname: 'a.b.com', service: 'http://x:1' }] }), {
      status: 400,
    });
    await assert.rejects(store.remove(bad), { status: 400 });
  }
  assert.throws(() => store.pathFor('config'), { code: 'RESERVED_NAME' });
});

test('tunnelConfig: atomic write produces the contract YAML and leaves no temp files', async (t) => {
  const { dir, store } = await setup(t);
  const r = await store.write('Nuevo', {
    uuid: UUID.toUpperCase(),
    ingress: [{ hostname: 'App.Example.com', service: 'http://localhost:3000' }],
  });
  assert.equal(r.uuid, UUID);
  const doc = YAML.parse(await fs.readFile(path.join(dir, 'Nuevo.yml'), 'utf8'));
  assert.deepEqual(doc, {
    tunnel: UUID,
    'credentials-file': `/home/appuser/.cloudflared/${UUID}.json`,
    ingress: [{ hostname: 'app.example.com', service: 'http://localhost:3000' }, { service: 'http_status:404' }],
  });
  assert.deepEqual(await fs.readdir(dir), ['Nuevo.yml']);
});

test('tunnelConfig: rewrite preserves unknown keys and per-host extras', async (t) => {
  const { dir, store } = await setup(t);
  await fs.writeFile(
    path.join(dir, 'T1.yml'),
    `tunnel: ${UUID}\ncredentials-file: /x.json\noriginRequest:\n  connectTimeout: 10s\ningress:\n  - hostname: a.example.com\n    service: http://localhost:1\n    originRequest:\n      noTLSVerify: true\n  - hostname: b.example.com\n    service: http://localhost:2\n  - service: http_status:404\n`,
  );
  await store.write('T1', {
    uuid: UUID,
    ingress: [
      { hostname: 'a.example.com', service: 'http://localhost:9' },
      { hostname: 'c.example.com', service: 'http://localhost:3' },
    ],
  });
  const doc = YAML.parse(await fs.readFile(path.join(dir, 'T1.yml'), 'utf8'));
  assert.deepEqual(doc.originRequest, { connectTimeout: '10s' });
  assert.equal(doc['credentials-file'], `/home/appuser/.cloudflared/${UUID}.json`);
  assert.deepEqual(doc.ingress, [
    { hostname: 'a.example.com', service: 'http://localhost:9', originRequest: { noTLSVerify: true } },
    { hostname: 'c.example.com', service: 'http://localhost:3' },
    { service: 'http_status:404' },
  ]);
});

test('tunnelConfig: write validates uuid and ingress', async (t) => {
  const { store } = await setup(t);
  await assert.rejects(store.write('T', { uuid: 'nope', ingress: [{ hostname: 'a.b.com', service: 'http://x:1' }] }), {
    code: 'INVALID_UUID',
  });
  await assert.rejects(store.write('T', { uuid: UUID, ingress: [] }), { code: 'INVALID_INGRESS' });
});

test('tunnelConfig: invalid YAML and missing uuid give clear errors', async (t) => {
  const { dir, store } = await setup(t);
  await fs.writeFile(path.join(dir, 'Bad.yml'), 'tunnel: [unclosed');
  await assert.rejects(store.read('Bad'), { code: 'CONFIG_INVALID' });
  await fs.writeFile(path.join(dir, 'NoId.yml'), 'ingress: []\n');
  await assert.rejects(store.read('NoId'), { code: 'CONFIG_INVALID' });
});

test('tunnelConfig: remove is idempotent', async (t) => {
  const { dir, store } = await setup(t);
  await fs.writeFile(path.join(dir, 'Gone.yml'), PROD_YAML);
  await store.remove('Gone');
  await store.remove('Gone');
  assert.equal(await store.exists('Gone'), false);
});

test('tunnelConfig: readState and readSystemConfig are tolerant and read-only', async (t) => {
  const { dir, store } = await setup(t);
  assert.deepEqual(await store.readState(), {});
  assert.equal(await store.readSystemConfig(), null);
  await fs.writeFile(path.join(dir, 'tunnel-state.json'), '{"EVapi":{"enabled":true}}');
  assert.deepEqual(await store.readState(), { EVapi: { enabled: true } });
  await fs.writeFile(path.join(dir, 'tunnel-state.json'), 'not json');
  assert.deepEqual(await store.readState(), {});
  const sys = `tunnel: ${UUID}  # comentario\ncredentials-file: /home/x/.cloudflared/${UUID}.json\ningress:\n  - hostname: deploy.example.com\n    service: http://localhost:3000\n  - service: http_status:404\n`;
  await fs.writeFile(path.join(dir, 'config.yml'), sys);
  const before = await fs.readFile(path.join(dir, 'config.yml'), 'utf8');
  assert.deepEqual(await store.readSystemConfig(), { name: UUID, uuid: UUID, hostnames: ['deploy.example.com'] });
  assert.equal(await fs.readFile(path.join(dir, 'config.yml'), 'utf8'), before);
});
