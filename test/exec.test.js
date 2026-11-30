'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runFile, spawnFile, ExecError } = require('../src/lib/exec');

const NODE = process.execPath;

test('runFile returns stdout and never interprets shell syntax', async () => {
  const payload = '$(id); `id` && id | cat "x";id;"';
  const { stdout, exitCode } = await runFile(NODE, ['-e', 'process.stdout.write(process.argv[1])', payload]);
  assert.equal(exitCode, 0);
  assert.equal(stdout, payload);
});

test('runFile rejects with ExecError on non-zero exit', async () => {
  await assert.rejects(runFile(NODE, ['-e', 'process.stderr.write("boom"); process.exit(3)']), (err) => {
    assert.ok(err instanceof ExecError);
    assert.equal(err.exitCode, 3);
    assert.equal(err.stderr, 'boom');
    assert.equal(err.timedOut, false);
    return true;
  });
});

test('runFile enforces timeout', async () => {
  await assert.rejects(runFile(NODE, ['-e', 'setTimeout(() => {}, 10000)'], { timeout: 200 }), (err) => {
    assert.ok(err instanceof ExecError);
    assert.equal(err.timedOut, true);
    return true;
  });
});

test('runFile reports missing binaries', async () => {
  await assert.rejects(runFile('definitely-not-a-binary-xyz', []), (err) => {
    assert.ok(err instanceof ExecError);
    assert.match(err.message, /not found/);
    return true;
  });
});

test('runFile passes stdin input', async () => {
  const { stdout } = await runFile(NODE, ['-e', 'process.stdin.pipe(process.stdout)'], { input: 'hola' });
  assert.equal(stdout, 'hola');
});

test('runFile/spawnFile validate arguments', () => {
  assert.throws(() => runFile('', []), TypeError);
  assert.throws(() => runFile('ls', '-la'), TypeError);
  assert.throws(() => runFile('ls', ['-la', 5]), TypeError);
  assert.throws(() => runFile('ls', ['a\0b']), TypeError);
  assert.throws(() => spawnFile('ls', 'x'), TypeError);
});

test('spawnFile forces shell:false', async () => {
  const child = spawnFile(NODE, ['-e', 'process.stdout.write(process.argv[1])', '$(id)'], { shell: true });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  await new Promise((resolve) => child.on('close', resolve));
  assert.equal(out, '$(id)');
});
