'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const v = require('../src/lib/validation');

const INJECTION = [
  'x";id;"',
  "x';id;'",
  'x$(id)',
  'x`id`',
  'x|id',
  'x&&id',
  'x;rm -rf /',
  'x\nid',
  'x\0',
  '../etc',
  '..',
  'a/b',
  'a\\b',
  '-rf',
  '--config',
  ' x',
  'x ',
  'túnel',
  'тоннель',
  'tunnel🚀',
  'ｘ', // fullwidth
  '',
];

test('tunnel names: valid', () => {
  for (const name of ['BLExample', 'EVapi', 'workflowAV', 'openClaw', 'a', 'A1', 'my_tunnel-2', 'x'.repeat(63)]) {
    assert.equal(v.isTunnelName(name), true, name);
  }
});

test('tunnel names: rejects injection, traversal, unicode, bad shape', () => {
  for (const name of [...INJECTION, '_x', '-x', 'x'.repeat(64), null, undefined, 42, {}, ['a']]) {
    assert.equal(v.isTunnelName(name), false, JSON.stringify(String(name)));
  }
});

test('assertTunnelName throws 400 AppError in Spanish', () => {
  assert.throws(() => v.assertTunnelName('x";id;"'), (err) => {
    assert.equal(err.status, 400);
    assert.equal(err.code, 'INVALID_TUNNEL_NAME');
    assert.match(err.message, /Nombre de túnel no válido/);
    return true;
  });
  assert.equal(v.assertTunnelName('EVapi'), 'EVapi');
});

test('hostnames', () => {
  for (const h of ['evapi.example.com', 'A.B.EXAMPLE.ORG', 'x.io', 'a-b.c-d.com', `${'a'.repeat(63)}.com`]) {
    assert.equal(v.isHostname(h), true, h);
  }
  const long = Array.from({ length: 5 }, () => 'a'.repeat(60)).join('.') + '.com'; // > 253
  for (const h of [
    'localhost',
    'a..com',
    '.a.com',
    'a.com.',
    '-a.com',
    'a-.com',
    `${'a'.repeat(64)}.com`,
    long,
    'a.com;id',
    'a.com\nb.com',
    'a.com/x',
    'a com.com',
    'ñandú.com',
    '1.2.3.4',
    '*.example.com',
    'x";id;".com',
    '',
    null,
  ]) {
    assert.equal(v.isHostname(h), false, JSON.stringify(h));
  }
});

test('services: valid forms', () => {
  for (const s of [
    'http://localhost:8787',
    'http://localhost',
    'https://127.0.0.1:443/api/v1',
    'http://my-service:3000/',
    'http://[::1]:8080',
    'tcp://localhost:5432',
    'ssh://localhost:22',
    'unix:/var/run/app.sock',
    'http_status:404',
    'http_status:503',
  ]) {
    assert.equal(v.isService(s), true, s);
  }
});

test('services: rejects injection and malformed values', () => {
  for (const s of [
    'http://localhost:8787;id',
    'http://localhost:80 && id',
    'http://localhost:80\nid',
    'http://localhost:$(id)',
    'http://loc`id`alhost',
    'http://localhost:0',
    'http://localhost:65536',
    'http://localhost:80?x=1',
    'http://localhost:80#frag',
    'http://user:pass@localhost',
    'ftp://localhost:21',
    'tcp://localhost',
    'ssh://localhost',
    'unix:relative.sock',
    'unix:/var/../etc/shadow',
    'unix:/tmp/a b',
    'http_status:99',
    'http_status:600',
    'http_status:abc',
    'x";id;"',
    'javascript:alert(1)',
    'http://localhost:80/ruta con espacio',
    'http://ñ.com',
    '',
    null,
  ]) {
    assert.equal(v.isService(s), false, JSON.stringify(s));
  }
});

test('ports', () => {
  assert.equal(v.isPort(1), true);
  assert.equal(v.isPort('65535'), true);
  for (const p of [0, 65536, -1, 1.5, '80a', '', null, '1e3']) assert.equal(v.isPort(p), false, String(p));
});

test('ingress: normalizes and accepts 1..50 rules', () => {
  const r = v.validateIngress([{ hostname: ' EVapi.Example.com ', service: ' http://localhost:8787 ' }]);
  assert.deepEqual(r, { ok: true, value: [{ hostname: 'evapi.example.com', service: 'http://localhost:8787' }] });
  const many = Array.from({ length: 50 }, (_, i) => ({ hostname: `h${i}.example.com`, service: 'http://localhost:80' }));
  assert.equal(v.validateIngress(many).ok, true);
});

test('ingress: rejects empty, too many, duplicates, bad rules', () => {
  const tooMany = Array.from({ length: 51 }, (_, i) => ({ hostname: `h${i}.example.com`, service: 'http://localhost:80' }));
  const cases = [
    [],
    tooMany,
    'nope',
    null,
    [null],
    [['a']],
    [{ hostname: 'a.com' }],
    [{ hostname: 'a.com', service: 'http://localhost:80;id' }],
    [{ hostname: 'x";id;"', service: 'http://localhost:80' }],
    [
      { hostname: 'a.com', service: 'http://localhost:80' },
      { hostname: 'A.COM', service: 'http://localhost:81' },
    ],
  ];
  for (const c of cases) {
    const r = v.validateIngress(c);
    assert.equal(r.ok, false, JSON.stringify(c)?.slice(0, 80));
    assert.equal(typeof r.error, 'string');
  }
  assert.throws(() => v.assertIngress([]), { status: 400, code: 'INVALID_INGRESS' });
});

test('safeConfigPath stays inside CONFIG_DIR and validates the name', () => {
  assert.equal(v.safeConfigPath('/etc/cloudflared', 'EVapi'), path.join('/etc/cloudflared', 'EVapi.yml'));
  assert.equal(v.safeConfigPath('/etc/cloudflared/', 'EVapi'), '/etc/cloudflared/EVapi.yml');
  for (const bad of ['../etc/passwd', '..', 'a/b', 'x";id;"', '']) {
    assert.throws(() => v.safeConfigPath('/etc/cloudflared', bad), { status: 400 });
  }
});

test('tunnelContainerName', () => {
  assert.equal(v.tunnelContainerName('BLExample'), 'cftunnel-blexample');
  assert.throws(() => v.tunnelContainerName('../x'));
});

test('parseLogLines clamps to 1..2000, default 200', () => {
  assert.equal(v.parseLogLines(undefined), 200);
  assert.equal(v.parseLogLines('50'), 50);
  assert.equal(v.parseLogLines('999999'), 2000);
  assert.equal(v.parseLogLines('0'), 200);
  assert.equal(v.parseLogLines('-5'), 200);
  assert.equal(v.parseLogLines('abc'), 200);
  assert.equal(v.parseLogLines('1.5'), 200);
});

test('isUuid', () => {
  assert.equal(v.isUuid('09348525-0000-4000-8000-000000000002'), true);
  assert.equal(v.isUuid('69348525-30c3-4307-afce-686a7bc1b79'), false);
  assert.equal(v.isUuid('../09348525-0000-4000-8000-000000000002'), false);
});
