'use strict';

/**
 * Reads and validates the environment. In production any problem aborts
 * startup (ConfigError); elsewhere problems become warnings and an ephemeral
 * session secret is generated so the app can still boot for development.
 */

const crypto = require('node:crypto');
const path = require('node:path');
const pkg = require('../package.json');

/** Placeholder values that must never be used in production. */
const EXAMPLE_SESSION_SECRETS = new Set([
  'your-secret-key-here',
  'cambia-esto-por-una-cadena-aleatoria-de-al-menos-32-caracteres',
]);
const EXAMPLE_PASSWORDS = new Set(['admin123', 'cambia-esta-contrasena']);
const LOG_LEVELS = new Set(['debug', 'info', 'warn', 'error', 'silent']);
const MIN_SECRET_LENGTH = 32;

class ConfigError extends Error {
  /** @param {string[]} problems */
  constructor(problems) {
    super(`Configuración inválida:\n - ${problems.join('\n - ')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

const str = (v) => (typeof v === 'string' ? v.trim() : '');

/**
 * @typedef {object} Config
 * @property {string} env
 * @property {boolean} isProduction
 * @property {number} port
 * @property {string} host
 * @property {string} adminUsername
 * @property {string} adminPassword        plain password ('' when a hash is used)
 * @property {string} adminPasswordHash    bcrypt hash ('' when a plain password is used)
 * @property {string} sessionSecret
 * @property {'auto'|boolean} cookieSecure
 * @property {string|number|boolean} trustProxy  Express `trust proxy` value
 * @property {string} configDir
 * @property {string} credentialsDir
 * @property {string} credentialsVolume   '' = autodetect from PANEL_CONTAINER_NAME
 * @property {string} panelContainerName
 * @property {string} cloudflaredImage
 * @property {string} cloudflaredBin
 * @property {string} tunnelUid
 * @property {string} systemConfig
 * @property {string} logLevel
 * @property {string[]} allowedOrigins  extra origins allowed to open the WebSocket (same host is always allowed)
 * @property {string} panelVersion
 * @property {string[]} warnings
 */

/**
 * @param {NodeJS.ProcessEnv} [env=process.env]
 * @returns {Readonly<Config>}
 * @throws {ConfigError} in production when anything is invalid
 */
function loadConfig(env = process.env) {
  const problems = [];
  const warnings = [];

  const nodeEnv = str(env.NODE_ENV) || 'production';
  const isProduction = nodeEnv === 'production';

  // --- network ---------------------------------------------------------
  const portRaw = str(env.PORT) || '3033';
  const port = /^[0-9]{1,5}$/.test(portRaw) ? Number(portRaw) : NaN;
  const fatal = [];
  if (!(port >= 1 && port <= 65535)) fatal.push(`PORT debe ser un número entre 1 y 65535 (recibido "${portRaw}")`);
  const host = str(env.HOST) || '0.0.0.0';

  // --- auth ------------------------------------------------------------
  const adminUsername = str(env.ADMIN_USERNAME);
  const adminPassword = typeof env.ADMIN_PASSWORD === 'string' ? env.ADMIN_PASSWORD : '';
  const adminPasswordHash = str(env.ADMIN_PASSWORD_HASH);

  if (!adminUsername) problems.push('ADMIN_USERNAME es obligatorio');
  if (!adminPassword && !adminPasswordHash) {
    problems.push('Define ADMIN_PASSWORD o ADMIN_PASSWORD_HASH');
  }
  if (adminPasswordHash && !/^\$2[aby]\$[0-9]{2}\$[./A-Za-z0-9]{53}$/.test(adminPasswordHash)) {
    problems.push('ADMIN_PASSWORD_HASH no es un hash bcrypt válido (recuerda escapar cada $ como $$ en docker compose)');
  }
  if (adminPassword && EXAMPLE_PASSWORDS.has(adminPassword)) {
    problems.push('ADMIN_PASSWORD usa el valor de ejemplo; cámbialo');
  }

  let sessionSecret = typeof env.SESSION_SECRET === 'string' ? env.SESSION_SECRET : '';
  if (!sessionSecret) {
    problems.push('SESSION_SECRET es obligatorio');
  } else if (EXAMPLE_SESSION_SECRETS.has(sessionSecret)) {
    problems.push('SESSION_SECRET usa el valor de ejemplo; genera uno nuevo (por ejemplo: openssl rand -hex 32)');
  } else if (sessionSecret.length < MIN_SECRET_LENGTH) {
    problems.push(`SESSION_SECRET debe tener al menos ${MIN_SECRET_LENGTH} caracteres (por ejemplo: openssl rand -hex 32)`);
  }

  // --- cookies / proxy -------------------------------------------------
  const cookieRaw = (str(env.COOKIE_SECURE) || 'auto').toLowerCase();
  let cookieSecure = 'auto';
  if (cookieRaw === 'true') cookieSecure = true;
  else if (cookieRaw === 'false') cookieSecure = false;
  else if (cookieRaw !== 'auto') fatal.push('COOKIE_SECURE debe ser auto, true o false');

  const trustRaw = str(env.TRUST_PROXY) || 'loopback';
  let trustProxy = trustRaw;
  if (trustRaw === 'true') trustProxy = true;
  else if (trustRaw === 'false') trustProxy = false;
  else if (/^[0-9]+$/.test(trustRaw)) trustProxy = Number(trustRaw);

  // --- paths / docker --------------------------------------------------
  const configDir = str(env.CONFIG_DIR) || '/etc/cloudflared';
  const credentialsDir = str(env.CREDENTIALS_DIR) || '/home/appuser/.cloudflared';
  for (const [k, v] of [['CONFIG_DIR', configDir], ['CREDENTIALS_DIR', credentialsDir]]) {
    if (!path.isAbsolute(v) || v.includes('\0')) fatal.push(`${k} debe ser una ruta absoluta`);
  }

  const credentialsVolume = str(env.CREDENTIALS_VOLUME);
  if (credentialsVolume && !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/.test(credentialsVolume)) {
    fatal.push('CREDENTIALS_VOLUME no es un nombre de volumen Docker válido');
  }
  const panelContainerName = str(env.PANEL_CONTAINER_NAME) || 'cloudflare-tunnel-admin';
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/.test(panelContainerName)) {
    fatal.push('PANEL_CONTAINER_NAME no es un nombre de contenedor válido');
  }
  const cloudflaredImage = str(env.CLOUDFLARED_IMAGE) || 'cloudflare/cloudflared:2026.11.2';
  if (!/^[a-z0-9][a-z0-9._/:@-]{0,254}$/i.test(cloudflaredImage)) {
    fatal.push('CLOUDFLARED_IMAGE no es una referencia de imagen válida');
  }
  const cloudflaredBin = str(env.CLOUDFLARED_BIN) || 'cloudflared';
  if (!/^[A-Za-z0-9._/-]+$/.test(cloudflaredBin)) fatal.push('CLOUDFLARED_BIN no es válido');
  const tunnelUid = str(env.TUNNEL_UID) || '1000:1000';
  if (!/^[0-9]{1,10}(:[0-9]{1,10})?$/.test(tunnelUid)) fatal.push('TUNNEL_UID debe tener el formato UID o UID:GID');
  const systemConfig = str(env.SYSTEM_CONFIG) || 'config.yml';
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*\.ya?ml$/.test(systemConfig)) {
    fatal.push('SYSTEM_CONFIG debe ser un nombre de archivo .yml dentro de CONFIG_DIR');
  }

  // --- websocket origins -----------------------------------------------
  const allowedOrigins = [];
  for (const raw of str(env.ALLOWED_ORIGINS).split(',').map((x) => x.trim()).filter(Boolean)) {
    let u = null;
    try {
      u = new URL(raw);
    } catch {
      u = null;
    }
    if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) {
      fatal.push(`ALLOWED_ORIGINS contiene un origen no válido: "${raw.slice(0, 100)}" (usa https://host[:puerto])`);
    } else {
      allowedOrigins.push(u.origin.toLowerCase());
    }
  }

  const logLevelRaw = (str(env.LOG_LEVEL) || 'info').toLowerCase();
  let logLevel = logLevelRaw;
  if (!LOG_LEVELS.has(logLevelRaw)) {
    warnings.push(`LOG_LEVEL "${logLevelRaw}" no es válido; se usa info`);
    logLevel = 'info';
  }

  // Structural errors are always fatal; secret problems only in production.
  if (fatal.length) throw new ConfigError([...fatal, ...problems]);
  if (problems.length) {
    if (isProduction) throw new ConfigError(problems);
    warnings.push(...problems);
    if (!sessionSecret || sessionSecret.length < MIN_SECRET_LENGTH || EXAMPLE_SESSION_SECRETS.has(sessionSecret)) {
      sessionSecret = crypto.randomBytes(32).toString('hex');
      warnings.push('Se generó un SESSION_SECRET temporal (las sesiones se pierden al reiniciar)');
    }
  }

  return Object.freeze({
    env: nodeEnv,
    isProduction,
    port,
    host,
    adminUsername,
    adminPassword: adminPasswordHash ? '' : adminPassword,
    adminPasswordHash,
    sessionSecret,
    cookieSecure,
    trustProxy,
    configDir: path.resolve(configDir),
    credentialsDir: path.resolve(credentialsDir),
    credentialsVolume,
    panelContainerName,
    cloudflaredImage,
    cloudflaredBin,
    tunnelUid,
    systemConfig,
    logLevel,
    allowedOrigins: Object.freeze(allowedOrigins),
    panelVersion: pkg.version,
    warnings: Object.freeze(warnings),
  });
}

module.exports = { loadConfig, ConfigError, MIN_SECRET_LENGTH, EXAMPLE_SESSION_SECRETS, EXAMPLE_PASSWORDS };
