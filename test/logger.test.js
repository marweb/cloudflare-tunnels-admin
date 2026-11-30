'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createLogger, redact } = require('../src/lib/logger');

function capture(level) {
  const lines = [];
  const sink = { out: (s) => lines.push(['out', s]), err: (s) => lines.push(['err', s]) };
  return { logger: createLogger({ level, sink }), lines };
}

test('respects level threshold and routes warn/error to stderr', () => {
  const { logger, lines } = capture('info');
  logger.debug('hidden');
  logger.info('visible');
  logger.error('bad');
  assert.equal(lines.length, 2);
  assert.equal(lines[0][0], 'out');
  assert.match(lines[0][1], /INFO {2}visible$/);
  assert.equal(lines[1][0], 'err');
});

test('silent logs nothing', () => {
  const { logger, lines } = capture('silent');
  logger.error('x');
  assert.equal(lines.length, 0);
});

test('redacts secrets at any depth', () => {
  const { logger, lines } = capture('debug');
  logger.info('login', { user: 'admin', password: 'p', nested: { sessionSecret: 's', cookie: 'c', ok: 1 }, list: [{ token: 't' }] });
  const line = lines[0][1];
  assert.doesNotMatch(line, /"p"|"s"|"c"|"t"/);
  assert.match(line, /"user":"admin"/);
  assert.match(line, /"ok":1/);
  assert.deepEqual(redact({ Authorization: 'Bearer x' }), { Authorization: '[REDACTED]' });
});

test('child loggers add scope', () => {
  const { logger, lines } = capture('info');
  logger.child('docker').child('events').info('hola');
  assert.match(lines[0][1], /\[docker:events\] hola/);
});
