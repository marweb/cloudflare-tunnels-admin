'use strict';

/**
 * Per-tunnel YAML files in CONFIG_DIR.
 *
 * Rules:
 *  - Paths ONLY via validation.safeConfigPath(config.configDir, name), and the
 *    system tunnel file (config.systemConfig) is never addressable as a tunnel.
 *  - Atomic writes: `<file>.tmp-<random>` in the same dir, fsync, rename.
 *  - YAML written: `tunnel: <uuid>`,
 *    `credentials-file: /home/appuser/.cloudflared/<uuid>.json`,
 *    `ingress: [...rules, {service: 'http_status:404'}]`. Other top-level keys
 *    and extra keys of rules whose hostname is kept (originRequest, path...)
 *    are preserved.
 *  - config.systemConfig and `tunnel-state.json` are never listed nor written.
 *
 * @typedef {{hostname: string, service: string}} IngressRule
 * @typedef {object} TunnelFile
 * @property {string} name
 * @property {string} uuid
 * @property {string} credentialsFile
 * @property {IngressRule[]} ingress   without the trailing catch-all
 * @property {string} path
 *
 * @typedef {object} TunnelConfigStore
 * @property {(name: string) => string} pathFor
 * @property {() => Promise<string[]>} listNames
 * @property {(name: string) => Promise<boolean>} exists
 * @property {(name: string) => Promise<TunnelFile>} read   AppError 404 if missing
 * @property {(name: string, data: {uuid: string, ingress: IngressRule[]}) => Promise<TunnelFile>} write
 * @property {(name: string) => Promise<void>} remove
 * @property {() => Promise<Record<string, {enabled?: boolean}>>} readState
 * @property {() => Promise<{name: string, uuid: string|null, hostnames: string[]}|null>} readSystemConfig
 */

const path = require('node:path');
const crypto = require('node:crypto');
const nodeFs = require('node:fs/promises');
const YAML = require('yaml');
const { safeConfigPath, isTunnelName, isUuid, assertTunnelName } = require('../lib/validation');
const { AppError } = require('../middleware/errors');

const CONTAINER_CREDENTIALS_DIR = '/home/appuser/.cloudflared';
const STATE_FILE = 'tunnel-state.json';
const CATCH_ALL = Object.freeze({ service: 'http_status:404' });
const MAX_FILE_BYTES = 256 * 1024;

/**
 * @param {object} deps
 * @param {import('../config').Config} deps.config
 * @param {ReturnType<import('../lib/logger').createLogger>} deps.logger
 * @param {typeof import('node:fs/promises')} [deps.fs] injectable for tests
 * @returns {TunnelConfigStore}
 */
function createTunnelConfig(deps) {
  const { config, logger } = deps;
  const fs = deps.fs || nodeFs;
  const configDir = path.resolve(config.configDir);
  const systemFile = path.join(configDir, config.systemConfig);

  function pathFor(name) {
    assertTunnelName(name);
    const full = safeConfigPath(configDir, name);
    if (full.toLowerCase() === systemFile.toLowerCase()) {
      throw new AppError('Ese nombre está reservado para el túnel del sistema', { status: 400, code: 'RESERVED_NAME' });
    }
    return full;
  }

  async function readText(file) {
    const st = await fs.stat(file);
    if (!st.isFile()) throw Object.assign(new Error('not a file'), { code: 'ENOENT' });
    if (st.size > MAX_FILE_BYTES) throw new Error('file too large');
    return fs.readFile(file, 'utf8');
  }

  async function listNames() {
    let entries;
    try {
      entries = await fs.readdir(configDir);
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw new AppError('No se pudo leer el directorio de configuración', { status: 500, code: 'CONFIG_DIR_ERROR', cause: err });
    }
    const names = [];
    for (const entry of entries) {
      if (entry === config.systemConfig || entry === STATE_FILE) continue;
      if (!entry.endsWith('.yml')) continue;
      const name = entry.slice(0, -4);
      if (!isTunnelName(name)) continue;
      names.push(name);
    }
    return names.sort((a, b) => a.localeCompare(b, 'es', { sensitivity: 'base' }));
  }

  async function exists(name) {
    try {
      const st = await fs.stat(pathFor(name));
      return st.isFile();
    } catch (err) {
      if (err instanceof AppError) throw err;
      return false;
    }
  }

  function parseIngress(list) {
    if (!Array.isArray(list)) return [];
    return list
      .filter((r) => r && typeof r === 'object' && typeof r.hostname === 'string' && typeof r.service === 'string')
      .map((r) => ({ hostname: r.hostname.toLowerCase(), service: r.service }));
  }

  async function readDoc(name) {
    const file = pathFor(name);
    let text;
    try {
      text = await readText(file);
    } catch (err) {
      if (err.code === 'ENOENT') {
        throw new AppError(`No existe la configuración del túnel "${name}"`, { status: 404, code: 'TUNNEL_NOT_FOUND' });
      }
      throw new AppError(`No se pudo leer la configuración del túnel "${name}"`, { status: 500, code: 'CONFIG_READ_ERROR', cause: err });
    }
    let doc;
    try {
      doc = YAML.parse(text);
    } catch (err) {
      throw new AppError(`La configuración del túnel "${name}" no es YAML válido`, { status: 500, code: 'CONFIG_INVALID', cause: err });
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
      throw new AppError(`La configuración del túnel "${name}" está vacía o no es válida`, { status: 500, code: 'CONFIG_INVALID' });
    }
    return { file, doc };
  }

  async function read(name) {
    const { file, doc } = await readDoc(name);
    const uuid = typeof doc.tunnel === 'string' && isUuid(doc.tunnel) ? doc.tunnel.toLowerCase() : null;
    if (!uuid) {
      throw new AppError(`La configuración del túnel "${name}" no tiene un UUID válido en "tunnel"`, {
        status: 500,
        code: 'CONFIG_INVALID',
      });
    }
    return {
      name,
      uuid,
      credentialsFile: typeof doc['credentials-file'] === 'string' ? doc['credentials-file'] : '',
      ingress: parseIngress(doc.ingress),
      path: file,
    };
  }

  async function atomicWrite(file, content) {
    const dir = path.dirname(file);
    const tmp = path.join(dir, `.${path.basename(file)}.tmp-${crypto.randomBytes(6).toString('hex')}`);
    let handle;
    try {
      handle = await fs.open(tmp, 'wx', 0o644);
      await handle.writeFile(content, 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      await fs.rename(tmp, file);
    } catch (err) {
      if (handle) await handle.close().catch(() => {});
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }

  async function write(name, data) {
    const file = pathFor(name);
    if (!data || !isUuid(data.uuid)) {
      throw new AppError('UUID de túnel no válido', { status: 400, code: 'INVALID_UUID' });
    }
    if (!Array.isArray(data.ingress) || data.ingress.length === 0) {
      throw new AppError('Debe haber al menos una regla de ingress', { status: 400, code: 'INVALID_INGRESS' });
    }
    const uuid = data.uuid.toLowerCase();

    // Preserve unknown top-level keys and per-rule extras of kept hostnames.
    let previous = {};
    const extrasByHost = new Map();
    try {
      previous = (await readDoc(name)).doc;
      if (Array.isArray(previous.ingress)) {
        for (const r of previous.ingress) {
          if (r && typeof r.hostname === 'string') {
            const { hostname, service: _s, ...extra } = r;
            extrasByHost.set(hostname.toLowerCase(), extra);
          }
        }
      }
    } catch (err) {
      if (!(err instanceof AppError) || err.code !== 'TUNNEL_NOT_FOUND') {
        logger.warn('Se reescribe una configuración ilegible', { name });
      }
      previous = {};
    }

    const ingress = data.ingress.map((r) => ({
      hostname: r.hostname.toLowerCase(),
      service: r.service,
      ...(extrasByHost.get(r.hostname.toLowerCase()) || {}),
    }));
    const { tunnel: _t, 'credentials-file': _c, ingress: _i, ...rest } = previous;
    const doc = {
      tunnel: uuid,
      'credentials-file': `${CONTAINER_CREDENTIALS_DIR}/${uuid}.json`,
      ...rest,
      ingress: [...ingress, { ...CATCH_ALL }],
    };
    try {
      await atomicWrite(file, YAML.stringify(doc, { lineWidth: 0 }));
    } catch (err) {
      throw new AppError(`No se pudo guardar la configuración del túnel "${name}"`, {
        status: 500,
        code: 'CONFIG_WRITE_ERROR',
        cause: err,
      });
    }
    logger.info('Configuración guardada', { name });
    return {
      name,
      uuid,
      credentialsFile: doc['credentials-file'],
      ingress: data.ingress.map((r) => ({ hostname: r.hostname.toLowerCase(), service: r.service })),
      path: file,
    };
  }

  async function remove(name) {
    const file = pathFor(name);
    try {
      await fs.unlink(file);
      logger.info('Configuración eliminada', { name });
    } catch (err) {
      if (err.code !== 'ENOENT') {
        throw new AppError(`No se pudo eliminar la configuración del túnel "${name}"`, {
          status: 500,
          code: 'CONFIG_WRITE_ERROR',
          cause: err,
        });
      }
    }
  }

  async function readState() {
    try {
      const parsed = JSON.parse(await readText(path.join(configDir, STATE_FILE)));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  async function readSystemConfig() {
    let doc;
    try {
      doc = YAML.parse(await readText(systemFile));
    } catch {
      return null;
    }
    if (!doc || typeof doc !== 'object') return null;
    const tunnel = typeof doc.tunnel === 'string' ? doc.tunnel.trim() : '';
    return {
      name: tunnel || path.basename(config.systemConfig, path.extname(config.systemConfig)),
      uuid: isUuid(tunnel) ? tunnel.toLowerCase() : null,
      hostnames: parseIngress(doc.ingress).map((r) => r.hostname),
    };
  }

  return { pathFor, listNames, exists, read, write, remove, readState, readSystemConfig };
}

module.exports = { createTunnelConfig, CONTAINER_CREDENTIALS_DIR, STATE_FILE };
