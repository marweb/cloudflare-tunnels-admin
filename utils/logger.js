const winston = require('winston');
const path = require('path');
const fs = require('fs-extra');

// Define log format
const logFormat = winston.format.combine(
  winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
  winston.format.errors({ stack: true }),
  winston.format.splat(),
  winston.format.json()
);

// Console format for better readability
const consoleFormat = winston.format.combine(
  winston.format.colorize(),
  winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
  winston.format.printf(({ timestamp, level, message, ...metadata }) => {
    let msg = `${timestamp} [${level}]: ${message}`;
    if (Object.keys(metadata).length > 0) {
      msg += ` ${JSON.stringify(metadata)}`;
    }
    return msg;
  })
);

// Default log directories (use writable project-local path when not provided)
const LOG_DIR = process.env.LOG_DIR || path.join(process.cwd(), 'logs');
const AUDIT_LOG_DIR = process.env.AUDIT_LOG_DIR || path.join(LOG_DIR, 'audit');

// Ensure log directories exist before initializing transports
fs.ensureDirSync(LOG_DIR);
fs.ensureDirSync(AUDIT_LOG_DIR);

// Surface the resolved paths in stdout once per process to aid deployments
if (!process.env.SUPPRESS_LOG_PATH_INFO) {
  console.info(`[logging] LOG_DIR resolved to: ${LOG_DIR}`);
  console.info(`[logging] AUDIT_LOG_DIR resolved to: ${AUDIT_LOG_DIR}`);
}

// Create logger instance
const logger = winston.createLogger({
  level: process.env.LOG_LEVEL || 'info',
  format: logFormat,
  defaultMeta: { service: 'cloudflare-tunnel-admin' },
  transports: [
    // Write all logs to console
    new winston.transports.Console({
      format: consoleFormat
    }),
    // Write all logs with level 'error' and below to error.log
    new winston.transports.File({
      filename: path.join(LOG_DIR, 'error.log'),
      level: 'error',
      maxsize: 10485760, // 10MB
      maxFiles: 5
    }),
    // Write all logs to combined.log
    new winston.transports.File({
      filename: path.join(LOG_DIR, 'combined.log'),
      maxsize: 10485760, // 10MB
      maxFiles: 10
    })
  ]
});

// If we're not in production, log to console with more details
if (process.env.NODE_ENV !== 'production') {
  logger.level = 'debug';
}

logger.LOG_DIR = LOG_DIR;
logger.AUDIT_LOG_DIR = AUDIT_LOG_DIR;

module.exports = logger;
