'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const ejs = require('ejs');
const { makeApp, login, request } = require('./helpers');

const ROOT = path.join(__dirname, '..');
const PUBLIC_JS = path.join(ROOT, 'public', 'js');

/** A tunnelService whose every method fails the test if called: pages must not touch services. */
function strictTunnelService() {
  const calls = [];
  const svc = new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === 'then') return undefined;
        return (...args) => {
          calls.push(String(prop));
          throw new Error(`tunnelService.${String(prop)} no debe llamarse al renderizar páginas (${args.length})`);
        };
      },
    },
  );
  return { svc, calls };
}

function listFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out;
}

test('GET /login renders the login page without a session', async () => {
  const { svc, calls } = strictTunnelService();
  const { app, config } = makeApp({ tunnelService: svc });
  const r = await request(app).get('/login').expect(200);
  assert.match(r.headers['content-type'], /text\/html/);
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.match(r.text, /<html lang="es">/);
  assert.match(r.text, /<meta name="csrf-token" content="[0-9a-f]{64}">/);
  assert.match(r.text, /id="login-form"/);
  assert.match(r.text, /<label class="label" for="username">Usuario<\/label>/);
  assert.match(r.text, /<label class="label" for="password">Contraseña<\/label>/);
  assert.match(r.text, /id="login-error"[^>]*role="alert"/);
  assert.match(r.text, /autocomplete="current-password"/);
  const v = config.panelVersion;
  assert.ok(r.text.includes(`/js/login.mjs?v=${v}`), 'login module with cache-busting query');
  assert.ok(r.text.includes(`/css/app.css?v=${v}`), 'stylesheet with cache-busting query');
  assert.ok(r.text.includes(`/js/theme-init.js?v=${v}`), 'theme init script');
  assert.match(r.text, /<script type="module" src="\/js\/login\.mjs/);
  assert.doesNotMatch(r.text, /socket\.io\.js/, 'login does not load socket.io');
  assert.deepEqual(calls, []);
});

test('GET / without a session redirects to /login; JSON clients get 401', async () => {
  const { app } = makeApp();
  const r = await request(app).get('/').set('Accept', 'text/html').expect(302);
  assert.equal(r.headers.location, '/login');
  const j = await request(app).get('/').set('Accept', 'application/json').expect(401);
  assert.equal(j.body.code, 'UNAUTHENTICATED');
  const legacy = await request(app).get('/dashboard').expect(302);
  assert.equal(legacy.headers.location, '/');
});

test('GET / with a session renders the dashboard shell (no service calls)', async () => {
  const { svc, calls } = strictTunnelService();
  const { app, config } = makeApp({ tunnelService: svc });
  const agent = request.agent(app);
  const { res } = await login(agent);
  assert.equal(res.status, 200);

  const again = await agent.get('/login').expect(302);
  assert.equal(again.headers.location, '/');

  const r = await agent.get('/').expect(200);
  assert.equal(r.headers['cache-control'], 'no-store');
  const html = r.text;
  const v = config.panelVersion;
  assert.match(html, /<meta name="csrf-token" content="[0-9a-f]{64}">/);
  assert.ok(html.includes(`v${v}`), 'panel version shown');
  assert.match(html, /<script src="\/socket\.io\/socket\.io\.js"><\/script>/);
  assert.ok(html.includes(`<script type="module" src="/js/dashboard.mjs?v=${v}"></script>`));
  for (const id of [
    'system-status',
    'system-tunnel',
    'tunnel-list',
    'empty-state',
    'tpl-tunnel-card',
    'tpl-rule',
    'tunnel-dialog',
    'delete-dialog',
    'logs-dialog',
    'toasts',
    'live-indicator',
    'logout-btn',
    'create-btn',
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `missing #${id}`);
  }
  for (const kpi of ['total', 'running', 'stopped', 'autostart']) assert.match(html, new RegExp(`data-kpi="${kpi}"`));
  for (const action of ['start', 'stop', 'restart', 'logs', 'edit', 'delete', 'deploy', 'autostart']) {
    assert.match(html, new RegExp(`data-action="${action}"`), `missing action ${action}`);
  }
  assert.match(html, /id="toasts" aria-live="polite"/);
  assert.match(html, /<dialog class="dialog[^"]*" id="tunnel-dialog" aria-labelledby=/);
  assert.match(html, /aria-busy="true"/, 'skeleton loading state');
  assert.match(html, />Túneles</);
  assert.deepEqual(calls, []);
});

test('rendered pages contain no inline styles (CSP style-src self)', async () => {
  const { app } = makeApp();
  const agent = request.agent(app);
  const pages = [(await agent.get('/login')).text, (await agent.get('/no-existe')).text];
  await login(agent);
  pages.push((await agent.get('/')).text);
  for (const html of pages) {
    assert.doesNotMatch(html, /\sstyle=/i);
    assert.doesNotMatch(html, /<style\b/i);
  }
});

test('404 page is the styled Spanish page', async () => {
  const { app } = makeApp();
  const r = await request(app).get('/no-existe').set('Accept', 'text/html').expect(404);
  assert.match(r.text, /Página no encontrada/);
  assert.match(r.text, /href="\/"/);
  assert.match(r.text, /\/css\/app\.css\?v=/);
});

test('error view escapes the message and shows the status', async () => {
  const html = await ejs.renderFile(path.join(ROOT, 'views', 'error.ejs'), {
    status: 418,
    message: '<img src=x onerror=alert(1)>',
    csrfToken: '',
    assetVersion: '1.0.0',
    user: null,
    title: 'Error',
  });
  assert.match(html, /418/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(html, /<img src=x/);
  const fallback = await ejs.renderFile(path.join(ROOT, 'views', 'error.ejs'), { csrfToken: '', assetVersion: '1', user: null });
  assert.match(fallback, /Error interno del servidor/);
});

test('client modules are served with a JavaScript MIME type and imports resolve', async () => {
  const { app } = makeApp();
  const files = listFiles(PUBLIC_JS).filter((f) => /\.(mjs|js)$/.test(f));
  assert.ok(files.some((f) => f.endsWith('dashboard.mjs')));
  for (const file of files) {
    const url = '/' + path.relative(path.join(ROOT, 'public'), file).split(path.sep).join('/');
    const r = await request(app).get(url).expect(200);
    assert.match(r.headers['content-type'], /javascript/, url);
    assert.equal(r.headers['set-cookie'], undefined, `${url} must not create a session`);
    const src = fs.readFileSync(file, 'utf8');
    for (const m of src.matchAll(/^\s*import\s[^'"]*['"]([^'"]+)['"]/gm)) {
      const target = path.resolve(path.dirname(file), m[1]);
      assert.ok(fs.existsSync(target), `${url}: import ${m[1]} not found`);
    }
  }
  const icon = await request(app).get('/img/favicon.svg').expect(200);
  assert.match(icon.headers['content-type'], /image\/svg\+xml/);
});

test('client code never injects HTML or evaluates strings', () => {
  for (const file of listFiles(PUBLIC_JS)) {
    const src = fs.readFileSync(file, 'utf8');
    const rel = path.relative(ROOT, file);
    assert.doesNotMatch(src, /\.(innerHTML|outerHTML)\s*[+]?=/, `${rel}: innerHTML`);
    assert.doesNotMatch(src, /insertAdjacentHTML|document\.write|\beval\(|new Function\(/, `${rel}: unsafe sink`);
    assert.doesNotMatch(src, /setAttribute\(\s*['"](style|on[a-z]+)['"]/, `${rel}: inline style/handler`);
    assert.doesNotMatch(src, /unpkg|jsdelivr|cdnjs|googleapis|gstatic/, `${rel}: external origin`);
  }
});

test('every icon referenced by views and scripts exists in the sprite', () => {
  const sprite = fs.readFileSync(path.join(ROOT, 'views', 'partials', 'icons.ejs'), 'utf8');
  const defined = new Set(Array.from(sprite.matchAll(/<symbol id="i-([a-z0-9-]+)"/g), (m) => m[1]));
  const used = new Set();
  const views = listFiles(path.join(ROOT, 'views'));
  for (const f of views) for (const m of fs.readFileSync(f, 'utf8').matchAll(/href="#i-([a-z0-9-]+)"/g)) used.add(m[1]);
  for (const f of listFiles(PUBLIC_JS)) {
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(/\bicon\(\s*'([a-z0-9-]+)'/g)) used.add(m[1]);
    // setIcon(el, <expr>): every string literal in the second argument.
    for (const m of src.matchAll(/(?<!function )\bsetIcon\([^,;]+,([^;]*)\);/g)) {
      for (const v of m[1].matchAll(/'([a-z0-9-]+)'/g)) used.add(v[1]);
    }
    for (const m of src.matchAll(/\b(?:ICONS)\s*=\s*\{([^}]*)\}/g)) {
      for (const v of m[1].matchAll(/:\s*'([a-z0-9-]+)'/g)) used.add(v[1]);
    }
  }
  assert.ok(used.size > 20);
  for (const name of used) assert.ok(defined.has(name), `icon #i-${name} is not defined in the sprite`);
});

test('client validation mirrors the server rules', async () => {
  const client = await import(pathToFileURL(path.join(PUBLIC_JS, 'lib', 'validate.mjs')).href);
  const server = require('../src/lib/validation');
  const names = ['BLExample', 'EVapi', 'a', '-bad', 'with space', 'x'.repeat(63), 'x'.repeat(64), 'ok_name-1', ''];
  for (const n of names) assert.equal(client.isTunnelName(n), server.isTunnelName(n), `name ${n}`);
  const hosts = ['app.example.com', 'APP.Example.COM', 'localhost', '1.2.3.4', 'a..b.com', '-a.com', 'a.b', `${'a'.repeat(64)}.com`];
  for (const h of hosts) assert.equal(client.isHostname(h), server.isHostname(h), `host ${h}`);
  const services = [
    'http://localhost:3000',
    'https://127.0.0.1:8443/path',
    'http://[::1]:80',
    'tcp://localhost:5432',
    'ssh://localhost:22',
    'ssh://localhost',
    'unix:/var/run/app.sock',
    'unix:/var/../etc',
    'http_status:404',
    'http_status:999',
    'ftp://x',
    'http://localhost:99999',
    'http://host/ path',
  ];
  for (const s of services) assert.equal(client.isService(s), server.isService(s), `service ${s}`);

  const r = client.validateRules([
    { hostname: 'A.example.com', service: '3000' },
    { hostname: 'a.example.com', service: 'bad' },
  ]);
  assert.equal(r.ok, false);
  assert.deepEqual(r.value[0], { hostname: 'a.example.com', service: 'http://localhost:3000' });
  assert.match(r.errors[1].hostname, /Repetido/);
  assert.match(r.errors[1].service, /http:\/\/host:puerto/);
  assert.equal(client.tunnelNameError('blexample', ['BLExample']), 'Ya existe un túnel con ese nombre');
  assert.equal(client.tunnelNameError('Nuevo', ['BLExample']), '');
});
