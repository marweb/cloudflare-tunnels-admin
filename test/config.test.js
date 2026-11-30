'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig, ConfigError } = require('../src/config');

const good = {
  NODE_ENV: 'production',
  ADMIN_USERNAME: 'admin',
  ADMIN_PASSWORD: 'una-contraseña-segura',
  SESSION_SECRET: 'b'.repeat(64),
};

test('defaults per contract', () => {
  const c = loadConfig(good);
  assert.equal(c.isProduction, true);
  assert.equal(c.port, 3033);
  assert.equal(c.host, '0.0.0.0');
  assert.equal(c.cookieSecure, 'auto');
  assert.equal(c.configDir, '/etc/cloudflared');
  assert.equal(c.credentialsDir, '/home/appuser/.cloudflared');
  assert.equal(c.credentialsVolume, '');
  assert.equal(c.panelContainerName, 'cloudflare-tunnel-admin');
  assert.equal(c.cloudflaredImage, 'cloudflare/cloudflared:2026.11.2');
  assert.equal(c.cloudflaredBin, 'cloudflared');
  assert.equal(c.tunnelUid, '1000:1000');
  assert.equal(c.systemConfig, 'config.yml');
  assert.equal(c.logLevel, 'info');
  assert.equal(c.trustProxy, 'loopback');
  assert.ok(Object.isFrozen(c));
});

test('NODE_ENV defaults to production', () => {
  const { NODE_ENV: _omit, ...rest } = good;
  assert.equal(loadConfig(rest).isProduction, true);
  assert.throws(() => loadConfig({}), ConfigError);
});

test('production aborts on missing secrets', () => {
  for (const key of ['ADMIN_USERNAME', 'ADMIN_PASSWORD', 'SESSION_SECRET']) {
    const env = { ...good, [key]: '' };
    assert.throws(() => loadConfig(env), (err) => {
      assert.ok(err instanceof ConfigError);
      assert.ok(err.problems.some((p) => p.includes(key === 'ADMIN_PASSWORD' ? 'ADMIN_PASSWORD' : key)), err.message);
      return true;
    });
  }
});

test('production rejects example values and short secrets', () => {
  assert.throws(() => loadConfig({ ...good, SESSION_SECRET: 'your-secret-key-here' }), /SESSION_SECRET usa el valor de ejemplo/);
  assert.throws(
    () => loadConfig({ ...good, SESSION_SECRET: 'cambia-esto-por-una-cadena-aleatoria-de-al-menos-32-caracteres' }),
    /ejemplo/,
  );
  assert.throws(() => loadConfig({ ...good, SESSION_SECRET: 'x'.repeat(31) }), /al menos 32/);
  assert.throws(() => loadConfig({ ...good, ADMIN_PASSWORD: 'admin123' }), /ADMIN_PASSWORD usa el valor de ejemplo/);
});

test('ADMIN_PASSWORD_HASH accepted instead of password; invalid hash rejected', () => {
  const hash = '$2b$10$' + 'a'.repeat(53);
  const c = loadConfig({ ...good, ADMIN_PASSWORD: '', ADMIN_PASSWORD_HASH: hash });
  assert.equal(c.adminPasswordHash, hash);
  assert.equal(c.adminPassword, '');
  assert.throws(() => loadConfig({ ...good, ADMIN_PASSWORD: '', ADMIN_PASSWORD_HASH: 'notahash' }), /bcrypt/);
});

test('non-production: problems become warnings and a temporary secret is generated', () => {
  const c = loadConfig({ NODE_ENV: 'development' });
  assert.equal(c.isProduction, false);
  assert.ok(c.sessionSecret.length >= 32);
  assert.ok(c.warnings.some((w) => w.includes('SESSION_SECRET')));
  assert.ok(c.warnings.some((w) => w.includes('ADMIN_USERNAME')));
});

test('structural errors are fatal in every environment', () => {
  const dev = { ...good, NODE_ENV: 'development' };
  assert.throws(() => loadConfig({ ...dev, PORT: 'abc' }), /PORT/);
  assert.throws(() => loadConfig({ ...dev, PORT: '70000' }), /PORT/);
  assert.throws(() => loadConfig({ ...dev, COOKIE_SECURE: 'maybe' }), /COOKIE_SECURE/);
  assert.throws(() => loadConfig({ ...dev, CONFIG_DIR: 'relative/dir' }), /CONFIG_DIR/);
  assert.throws(() => loadConfig({ ...dev, TUNNEL_UID: 'root' }), /TUNNEL_UID/);
  assert.throws(() => loadConfig({ ...dev, SYSTEM_CONFIG: '../config.yml' }), /SYSTEM_CONFIG/);
  assert.throws(() => loadConfig({ ...dev, CREDENTIALS_VOLUME: 'bad volume' }), /CREDENTIALS_VOLUME/);
  assert.throws(() => loadConfig({ ...dev, CLOUDFLARED_IMAGE: 'img;id' }), /CLOUDFLARED_IMAGE/);
});

test('parses COOKIE_SECURE, TRUST_PROXY and overrides', () => {
  assert.equal(loadConfig({ ...good, COOKIE_SECURE: 'true' }).cookieSecure, true);
  assert.equal(loadConfig({ ...good, COOKIE_SECURE: 'FALSE' }).cookieSecure, false);
  assert.equal(loadConfig({ ...good, TRUST_PROXY: '1' }).trustProxy, 1);
  assert.equal(loadConfig({ ...good, TRUST_PROXY: 'false' }).trustProxy, false);
  const c = loadConfig({ ...good, PORT: '3091', CONFIG_DIR: '/tmp/x/', CREDENTIALS_VOLUME: 'proj_cloudflared_credentials' });
  assert.equal(c.port, 3091);
  assert.equal(c.configDir, '/tmp/x');
  assert.equal(c.credentialsVolume, 'proj_cloudflared_credentials');
});

test('invalid LOG_LEVEL falls back to info with a warning', () => {
  const c = loadConfig({ ...good, LOG_LEVEL: 'loud' });
  assert.equal(c.logLevel, 'info');
  assert.ok(c.warnings.length > 0);
});

test('config: ALLOWED_ORIGINS is parsed and validated', () => {
  assert.deepEqual(loadConfig({ ...good }).allowedOrigins, []);
  const c = loadConfig({ ...good, ALLOWED_ORIGINS: 'https://Panel.Example.com, http://10.0.0.5:3033/' });
  assert.deepEqual(c.allowedOrigins, ['https://panel.example.com', 'http://10.0.0.5:3033']);
  assert.throws(() => loadConfig({ ...good, ALLOWED_ORIGINS: 'javascript:alert(1)' }), /ALLOWED_ORIGINS/);
  assert.throws(() => loadConfig({ ...good, ALLOWED_ORIGINS: 'no es una url' }), /ALLOWED_ORIGINS/);
});
