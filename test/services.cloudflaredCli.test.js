'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { loadConfig } = require('../src/config');
const { createLogger } = require('../src/lib/logger');
const { ExecError } = require('../src/lib/exec');
const { createCloudflaredCli, sanitizeReason } = require('../src/services/cloudflaredCli');
const { testEnv } = require('./helpers');

const UUID = '11111111-2222-4333-8444-555555555555';
const logger = createLogger({ level: 'silent' });

function execError(stderr, extra = {}) {
  return new ExecError('cloudflared exited with code 1', {
    cmd: 'cloudflared',
    args: [],
    exitCode: 1,
    signal: null,
    stdout: '',
    stderr,
    timedOut: false,
    ...extra,
  });
}

async function setup(t, handler) {
  const creds = await fs.mkdtemp(path.join(os.tmpdir(), 'cfta-creds-'));
  t.after(() => fs.rm(creds, { recursive: true, force: true }));
  const config = loadConfig(testEnv({ CREDENTIALS_DIR: creds }));
  const calls = [];
  let clock = 1_000_000;
  const runFile = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    assert.ok(Array.isArray(args) && args.every((a) => typeof a === 'string'), 'args must be a string array');
    assert.notEqual(opts.shell, true);
    return handler(args, { creds });
  };
  const cli = createCloudflaredCli({ config, logger, runFile, now: () => clock });
  return { cli, calls, creds, config, advance: (ms) => (clock += ms) };
}

test('cli: child env only carries TUNNEL_ORIGIN_CERT, never panel secrets', async (t) => {
  const { cli, calls, creds } = await setup(t, () => ({ stdout: 'cloudflared version 2026.11.2 (built 2026-11-23)', stderr: '' }));
  assert.equal(await cli.version(), '2026.11.2');
  assert.equal(await cli.version(), '2026.11.2');
  assert.equal(calls.length, 1, 'version is memoized');
  const env = calls[0].opts.env;
  assert.equal(env.TUNNEL_ORIGIN_CERT, path.join(creds, 'cert.pem'));
  assert.equal(env.ADMIN_PASSWORD, undefined);
  assert.equal(env.SESSION_SECRET, undefined);
  assert.ok(calls[0].opts.timeout > 0);
});

test('cli: version returns null when the binary is missing', async (t) => {
  const { cli } = await setup(t, () => {
    throw execError('', { exitCode: null, cause: Object.assign(new Error('spawn'), { code: 'ENOENT' }) });
  });
  assert.equal(await cli.version(), null);
});

test('cli: isAuthenticated checks cert.pem', async (t) => {
  const { cli, creds } = await setup(t, () => ({ stdout: '' }));
  assert.equal(await cli.isAuthenticated(), false);
  await fs.writeFile(path.join(creds, 'cert.pem'), 'x');
  assert.equal(await cli.isAuthenticated(), true);
});

test('cli: listTunnels parses json and caches 15 s', async (t) => {
  const out = JSON.stringify([
    { id: UUID, name: 'EVapi', created_at: '2025-01-01T00:00:00Z', connections: [{ id: 'a' }, { id: 'b' }] },
    { id: 'not-a-uuid', name: 'bad' },
  ]);
  const { cli, calls, advance } = await setup(t, () => ({ stdout: out }));
  const list = await cli.listTunnels();
  assert.deepEqual(calls[0].args, ['tunnel', 'list', '--output', 'json']);
  assert.equal(list.length, 1);
  assert.equal(list[0].name, 'EVapi');
  assert.equal(cli.connectionCount(UUID), 2);
  await cli.listTunnels();
  assert.equal(calls.length, 1, 'cached');
  advance(16_000);
  await cli.listTunnels();
  assert.equal(calls.length, 2, 'cache expired');
  await cli.listTunnels({ fresh: true });
  assert.equal(calls.length, 3);
});

test('cli: tunnelInfo counts edge connections, caches, returns null when missing', async (t) => {
  let missing = false;
  const { cli, calls } = await setup(t, (args) => {
    if (missing) throw execError('tunnel not found');
    assert.deepEqual(args, ['tunnel', 'info', '--output', 'json', UUID]);
    return { stdout: JSON.stringify({ id: UUID, name: 'X', conns: [{ id: 'c1', edges: [{}, {}, {}, {}] }] }) };
  });
  const info = await cli.tunnelInfo(UUID);
  assert.equal(info.connections.length, 4);
  await cli.tunnelInfo(UUID);
  assert.equal(calls.length, 1);
  cli.invalidate();
  missing = true;
  assert.equal(await cli.tunnelInfo(UUID), null);
  await assert.rejects(cli.tunnelInfo('../etc'), { code: 'INVALID_UUID' });
});

test('cli: createTunnel writes credentials as <uuid>.json in CREDENTIALS_DIR', async (t) => {
  const { cli, calls, creds } = await setup(t, async (args) => {
    const i = args.indexOf('--credentials-file');
    await fs.writeFile(args[i + 1], '{"TunnelSecret":"x"}');
    return { stdout: JSON.stringify({ id: UUID, name: 'Nuevo' }) };
  });
  const r = await cli.createTunnel('Nuevo');
  assert.equal(r.uuid, UUID);
  assert.equal(r.credentialsFile, path.join(creds, `${UUID}.json`));
  const st = await fs.stat(r.credentialsFile);
  assert.equal(st.mode & 0o777, 0o600);
  const args = calls[0].args;
  assert.deepEqual(args.slice(0, 4), ['tunnel', 'create', '--output', 'json']);
  assert.equal(args[args.length - 1], 'Nuevo');
  assert.equal(path.dirname(args[5]), creds);
  const left = (await fs.readdir(creds)).filter((f) => f.startsWith('.nuevo-'));
  assert.deepEqual(left, []);
});

test('cli: createTunnel validates the name before running anything', async (t) => {
  const { cli, calls } = await setup(t, () => ({ stdout: '' }));
  await assert.rejects(cli.createTunnel('a b; rm -rf /'), { code: 'INVALID_TUNNEL_NAME' });
  await assert.rejects(cli.createTunnel('--help'), { code: 'INVALID_TUNNEL_NAME' });
  assert.equal(calls.length, 0);
});

test('cli: createTunnel maps "already exists" to 409 in Spanish', async (t) => {
  const { cli } = await setup(t, () => {
    throw execError('2026-11-30T00:00:00Z ERR failed to create tunnel: tunnel with name already exists');
  });
  await assert.rejects(cli.createTunnel('Dup'), (err) => {
    assert.equal(err.status, 409);
    assert.equal(err.code, 'TUNNEL_EXISTS');
    assert.match(err.message, /Ya existe/);
    return true;
  });
});

test('cli: missing cert maps to NOT_AUTHENTICATED; timeouts to 504', async (t) => {
  let mode = 'cert';
  const { cli } = await setup(t, () => {
    if (mode === 'cert') throw execError('Cannot determine default origin certificate path. No file cert.pem in [/home/x]');
    throw execError('', { timedOut: true, exitCode: null });
  });
  await assert.rejects(cli.listTunnels(), { code: 'NOT_AUTHENTICATED', status: 412 });
  mode = 'timeout';
  await assert.rejects(cli.listTunnels(), { code: 'CLOUDFLARE_TIMEOUT', status: 504 });
});

test('cli: routeDns without overwrite when new, reports already-routed', async (t) => {
  let out = 'Added CNAME app.example.com which will route to this tunnel tunnelID=' + UUID;
  const { cli, calls } = await setup(t, () => ({ stdout: '', stderr: out }));
  const r = await cli.routeDns(UUID, 'App.Example.com');
  assert.deepEqual(r, { hostname: 'app.example.com', created: true, overwritten: false });
  assert.deepEqual(calls[0].args, ['tunnel', 'route', 'dns', UUID, 'app.example.com']);
  out = 'app.example.com is already configured to route to your tunnel tunnelID=' + UUID;
  const r2 = await cli.routeDns(UUID, 'app.example.com');
  assert.equal(r2.created, false);
  assert.equal(calls.length, 2, 'no overwrite when already routed to this tunnel');
});

test('cli: routeDns never overwrites an existing record unless explicitly asked', async (t) => {
  const { cli, calls } = await setup(t, (args) => {
    if (!args.includes('--overwrite-dns')) {
      throw execError('Failed to add route: code: 1003, reason: An A, AAAA, or CNAME record with that host already exists.');
    }
    return { stdout: 'ok' };
  });
  await assert.rejects(cli.routeDns(UUID, 'old.example.com'), (err) => {
    assert.equal(err.code, 'DNS_RECORD_EXISTS');
    assert.equal(err.status, 409);
    assert.match(err.message, /Ya existe un registro DNS para old\.example\.com/);
    return true;
  });
  assert.equal(calls.length, 1, 'no automatic --overwrite-dns');
  const r = await cli.routeDns(UUID, 'old.example.com', { overwrite: true });
  assert.deepEqual(r, { hostname: 'old.example.com', created: true, overwritten: true });
  assert.deepEqual(calls[2].args, ['tunnel', 'route', 'dns', '--overwrite-dns', UUID, 'old.example.com']);
});

test('cli: routeDns surfaces Cloudflare errors in Spanish without paths', async (t) => {
  const { cli } = await setup(t, () => {
    throw execError('2026-11-30T00:00:00Z ERR Failed to add route: could not find zone other.org (config /home/appuser/.cloudflared/abc.json)');
  });
  await assert.rejects(cli.routeDns(UUID, 'x.other.org'), (err) => {
    assert.equal(err.code, 'DNS_ROUTE_FAILED');
    assert.match(err.message, /No se pudo crear la ruta DNS para x\.other\.org/);
    assert.doesNotMatch(err.message, /\/home\/appuser/);
    return true;
  });
  await assert.rejects(cli.routeDns(UUID, 'not a host'), { code: 'INVALID_INGRESS' });
  await assert.rejects(cli.routeDns('$(id)', 'a.example.com'), { code: 'INVALID_UUID' });
});

test('cli: deleteTunnel uses -f and treats "not found" as already deleted', async (t) => {
  let missing = false;
  const { cli, calls } = await setup(t, () => {
    if (missing) throw execError('tunnel not found');
    return { stdout: '' };
  });
  assert.deepEqual(await cli.deleteTunnel(UUID), { deleted: true });
  assert.deepEqual(calls[0].args, ['tunnel', 'delete', '-f', UUID]);
  missing = true;
  assert.deepEqual(await cli.deleteTunnel(UUID), { deleted: false });
});

test('cli: credentials helpers stay inside CREDENTIALS_DIR', async (t) => {
  const { cli, creds } = await setup(t, () => ({ stdout: '' }));
  await fs.writeFile(path.join(creds, `${UUID}.json`), '{}');
  assert.equal(await cli.hasCredentials(UUID), true);
  await cli.removeCredentials(UUID);
  assert.equal(await cli.hasCredentials(UUID), false);
  await assert.rejects(cli.removeCredentials('../../etc/passwd'), { code: 'INVALID_UUID' });
});

test('sanitizeReason strips paths and tokens', () => {
  const r = sanitizeReason('2026-11-30T00:00:00Z ERR error reading /home/appuser/.cloudflared/cert.pem token=' + 'A'.repeat(60));
  assert.doesNotMatch(r, /appuser|AAAAAAAAAA/);
  assert.match(r, /<ruta>/);
});
