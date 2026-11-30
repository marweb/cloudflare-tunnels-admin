'use strict';

/**
 * Minimal leveled logger. Writes one line per entry to stdout/stderr:
 *   2026-11-30T12:00:00.000Z INFO  [scope] message {"key":"value"}
 * Metadata keys that look like secrets (password, secret, token, cookie,
 * session, authorization) are always redacted, at any depth.
 */

const LEVELS = Object.freeze({ debug: 10, info: 20, warn: 30, error: 40, silent: 100 });
const SENSITIVE_KEY = /pass(word)?|secret|token|cookie|session|authori[sz]ation|credential|hash/i;
const REDACTED = '[REDACTED]';

function redact(value, depth = 0) {
  if (value === null || typeof value !== 'object') return value;
  if (depth > 5) return '[...]';
  if (value instanceof Error) {
    // Never print stacks of errors that might carry command output with secrets
    // at info level; the message is enough. Stack only at debug via `err.stack`.
    return { name: value.name, message: value.message, code: value.code };
  }
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = SENSITIVE_KEY.test(k) ? REDACTED : redact(v, depth + 1);
  }
  return out;
}

function safeStringify(meta) {
  try {
    return JSON.stringify(redact(meta));
  } catch {
    return '"[unserializable]"';
  }
}

/**
 * @param {object} [opts]
 * @param {string} [opts.level='info'] debug|info|warn|error|silent
 * @param {string} [opts.scope]
 * @param {{out: (s: string) => void, err: (s: string) => void}} [opts.sink] for tests
 * @returns {{debug: Function, info: Function, warn: Function, error: Function, child: (scope: string) => object, level: string}}
 */
function createLogger(opts = {}) {
  const level = Object.hasOwn(LEVELS, opts.level) ? opts.level : 'info';
  const threshold = LEVELS[level];
  const scope = opts.scope;
  const sink = opts.sink || {
    out: (s) => process.stdout.write(s + '\n'),
    err: (s) => process.stderr.write(s + '\n'),
  };

  function log(lvl, message, meta) {
    if (LEVELS[lvl] < threshold) return;
    let line = `${new Date().toISOString()} ${lvl.toUpperCase().padEnd(5)}`;
    if (scope) line += ` [${scope}]`;
    line += ` ${String(message)}`;
    if (meta !== undefined) line += ` ${safeStringify(meta)}`;
    (LEVELS[lvl] >= LEVELS.warn ? sink.err : sink.out)(line);
  }

  return {
    level,
    debug: (m, meta) => log('debug', m, meta),
    info: (m, meta) => log('info', m, meta),
    warn: (m, meta) => log('warn', m, meta),
    error: (m, meta) => log('error', m, meta),
    child: (childScope) =>
      createLogger({ level, sink, scope: scope ? `${scope}:${childScope}` : childScope }),
  };
}

module.exports = { createLogger, redact, LEVELS };
