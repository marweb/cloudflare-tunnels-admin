'use strict';

/**
 * Process execution helpers. NEVER use a shell: every call goes through
 * execFile/spawn with `shell: false` and an explicit argument array.
 */

const { execFile, spawn } = require('node:child_process');

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_BUFFER = 10 * 1024 * 1024;

class ExecError extends Error {
  /**
   * @param {string} message
   * @param {{cmd: string, args: string[], exitCode: number|null, signal: string|null,
   *          stdout: string, stderr: string, timedOut: boolean, cause?: Error}} info
   */
  constructor(message, info) {
    super(message, info.cause ? { cause: info.cause } : undefined);
    this.name = 'ExecError';
    this.cmd = info.cmd;
    this.args = info.args;
    this.exitCode = info.exitCode;
    this.signal = info.signal;
    this.stdout = info.stdout;
    this.stderr = info.stderr;
    this.timedOut = info.timedOut;
  }
}

function assertCommand(cmd, args) {
  if (typeof cmd !== 'string' || cmd.length === 0) {
    throw new TypeError('runFile: cmd must be a non-empty string');
  }
  if (!Array.isArray(args) || !args.every((a) => typeof a === 'string')) {
    throw new TypeError('runFile: args must be an array of strings');
  }
  if (args.some((a) => a.includes('\0'))) {
    throw new TypeError('runFile: args must not contain NUL bytes');
  }
}

/**
 * Run a binary and collect its output.
 * @param {string} cmd   binary name or absolute path
 * @param {string[]} args argument array (never concatenated into a string)
 * @param {object} [opts]
 * @param {number} [opts.timeout=60000] ms; the child gets SIGKILL when exceeded
 * @param {string} [opts.cwd]
 * @param {NodeJS.ProcessEnv} [opts.env]
 * @param {string} [opts.input] written to stdin, then stdin is closed
 * @param {number} [opts.maxBuffer=10MiB]
 * @returns {Promise<{stdout: string, stderr: string, exitCode: number}>}
 *   Rejects with ExecError on non-zero exit, signal, timeout or spawn failure.
 */
function runFile(cmd, args = [], opts = {}) {
  assertCommand(cmd, args);
  const timeout = opts.timeout ?? DEFAULT_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const child = execFile(
      cmd,
      args,
      {
        shell: false,
        windowsHide: true,
        timeout,
        killSignal: 'SIGKILL',
        maxBuffer: opts.maxBuffer ?? DEFAULT_MAX_BUFFER,
        cwd: opts.cwd,
        env: opts.env,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ stdout, stderr, exitCode: 0 });
          return;
        }
        const timedOut = Boolean(error.killed && error.signal === 'SIGKILL' && timeout > 0);
        const exitCode = typeof error.code === 'number' ? error.code : null;
        const reason = timedOut
          ? `timed out after ${timeout} ms`
          : exitCode !== null
            ? `exited with code ${exitCode}`
            : error.code === 'ENOENT'
              ? 'binary not found'
              : error.message;
        reject(
          new ExecError(`${cmd} ${reason}`, {
            cmd,
            args,
            exitCode,
            signal: error.signal ?? null,
            stdout: stdout ?? '',
            stderr: stderr ?? '',
            timedOut,
            cause: error,
          }),
        );
      },
    );
    if (opts.input !== undefined && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(opts.input);
    }
  });
}

/**
 * Spawn a long-running process (e.g. to stream output). Caller owns the child.
 * @param {string} cmd
 * @param {string[]} args
 * @param {import('node:child_process').SpawnOptions} [opts] `shell` is always forced to false
 * @returns {import('node:child_process').ChildProcess}
 */
function spawnFile(cmd, args = [], opts = {}) {
  assertCommand(cmd, args);
  return spawn(cmd, args, { ...opts, shell: false, windowsHide: true });
}

module.exports = { runFile, spawnFile, ExecError, DEFAULT_TIMEOUT_MS };
