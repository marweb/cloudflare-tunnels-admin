const winston = require('winston');
const path = require('path');
const fs = require('fs-extra');

/**
 * Audit Logger for Critical Security Actions
 * Logs all security-relevant events for compliance and forensics
 */

// Default log directory
const LOG_DIR = process.env.LOG_DIR || '/var/log/cloudflare-tunnel-admin';

// Ensure audit log directory exists
const AUDIT_LOG_DIR = process.env.AUDIT_LOG_DIR || path.join(LOG_DIR, 'audit');
fs.ensureDirSync(AUDIT_LOG_DIR);

// Define audit log format
const auditFormat = winston.format.combine(
  winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
  winston.format.errors({ stack: true }),
  winston.format.json()
);

// Create audit logger instance
const auditLogger = winston.createLogger({
  level: 'info',
  format: auditFormat,
  defaultMeta: {
    service: 'cloudflare-tunnel-admin',
    type: 'audit'
  },
  transports: [
    // Write all audit logs to audit.log
    new winston.transports.File({
      filename: path.join(AUDIT_LOG_DIR, 'audit.log'),
      maxsize: 10485760, // 10MB
      maxFiles: 10,
      tailable: true
    }),
    // Also write to security-specific log
    new winston.transports.File({
      filename: path.join(AUDIT_LOG_DIR, 'security.log'),
      level: 'warn', // Only warnings and errors
      maxsize: 10485760,
      maxFiles: 5
    })
  ]
});

// In development, also log to console
if (process.env.NODE_ENV !== 'production') {
  auditLogger.add(new winston.transports.Console({
    format: winston.format.combine(
      winston.format.colorize(),
      winston.format.simple()
    )
  }));
}

/**
 * Audit event types
 */
const AuditEventType = {
  // Authentication events
  AUTH_LOGIN_SUCCESS: 'auth.login.success',
  AUTH_LOGIN_FAILED: 'auth.login.failed',
  AUTH_LOGOUT: 'auth.logout',
  AUTH_SESSION_EXPIRED: 'auth.session.expired',
  AUTH_RATE_LIMITED: 'auth.rate_limited',

  // Tunnel management events
  TUNNEL_CREATE: 'tunnel.create',
  TUNNEL_DELETE: 'tunnel.delete',
  TUNNEL_START: 'tunnel.start',
  TUNNEL_STOP: 'tunnel.stop',
  TUNNEL_RESTART: 'tunnel.restart',
  TUNNEL_AUTOSTART_ENABLED: 'tunnel.autostart.enabled',
  TUNNEL_AUTOSTART_DISABLED: 'tunnel.autostart.disabled',

  // System events
  SYSTEM_CLOUDFLARED_INSTALL: 'system.cloudflared.install',
  SYSTEM_TERMINAL_COMMAND: 'system.terminal.command',
  SYSTEM_CONFIG_CHANGE: 'system.config.change',

  // Security events
  SECURITY_CSRF_INVALID: 'security.csrf.invalid',
  SECURITY_XSS_ATTEMPT: 'security.xss.attempt',
  SECURITY_INJECTION_ATTEMPT: 'security.injection.attempt',
  SECURITY_UNAUTHORIZED_ACCESS: 'security.unauthorized.access',

  // Error events
  ERROR_SYSTEM: 'error.system',
  ERROR_APPLICATION: 'error.application'
};

/**
 * Log an audit event
 * @param {string} eventType - Type of event (use AuditEventType)
 * @param {object} data - Event data
 * @param {object} req - Express request object (optional)
 */
function logAuditEvent(eventType, data = {}, req = null) {
  const auditEntry = {
    event: eventType,
    timestamp: new Date().toISOString(),
    ...data
  };

  // Add request metadata if available
  if (req) {
    auditEntry.request = {
      ip: req.ip || req.connection?.remoteAddress,
      userAgent: req.get('user-agent'),
      method: req.method,
      url: req.originalUrl || req.url,
      session: {
        authenticated: req.session?.authenticated || false,
        username: req.session?.username || 'anonymous'
      }
    };
  }

  // Determine log level based on event type
  let level = 'info';
  if (eventType.includes('failed') || eventType.includes('error')) {
    level = 'error';
  } else if (eventType.includes('security') || eventType.includes('rate_limited')) {
    level = 'warn';
  }

  // Log the event
  auditLogger.log(level, 'Audit Event', auditEntry);
}

/**
 * Authentication audit helpers
 */
const auditAuth = {
  loginSuccess: (username, req) => {
    logAuditEvent(AuditEventType.AUTH_LOGIN_SUCCESS, {
      username,
      success: true
    }, req);
  },

  loginFailed: (username, reason, req) => {
    logAuditEvent(AuditEventType.AUTH_LOGIN_FAILED, {
      username,
      reason,
      success: false
    }, req);
  },

  logout: (username, req) => {
    logAuditEvent(AuditEventType.AUTH_LOGOUT, {
      username
    }, req);
  },

  rateLimited: (req) => {
    logAuditEvent(AuditEventType.AUTH_RATE_LIMITED, {
      message: 'Rate limit exceeded'
    }, req);
  }
};

/**
 * Tunnel management audit helpers
 */
const auditTunnel = {
  create: (tunnelName, config, req) => {
    logAuditEvent(AuditEventType.TUNNEL_CREATE, {
      tunnelName,
      hostname: config.hostname,
      port: config.port,
      autoStart: config.autoStart
    }, req);
  },

  delete: (tunnelName, req) => {
    logAuditEvent(AuditEventType.TUNNEL_DELETE, {
      tunnelName
    }, req);
  },

  start: (tunnelName, req) => {
    logAuditEvent(AuditEventType.TUNNEL_START, {
      tunnelName
    }, req);
  },

  stop: (tunnelName, req) => {
    logAuditEvent(AuditEventType.TUNNEL_STOP, {
      tunnelName
    }, req);
  },

  restart: (tunnelName, req) => {
    logAuditEvent(AuditEventType.TUNNEL_RESTART, {
      tunnelName
    }, req);
  },

  autoStartChange: (tunnelName, enabled, req) => {
    logAuditEvent(
      enabled ? AuditEventType.TUNNEL_AUTOSTART_ENABLED : AuditEventType.TUNNEL_AUTOSTART_DISABLED,
      { tunnelName, enabled },
      req
    );
  }
};

/**
 * System audit helpers
 */
const auditSystem = {
  cloudflaredInstall: (req) => {
    logAuditEvent(AuditEventType.SYSTEM_CLOUDFLARED_INSTALL, {
      message: 'Cloudflared installation initiated'
    }, req);
  },

  terminalCommand: (command, allowed, req) => {
    logAuditEvent(AuditEventType.SYSTEM_TERMINAL_COMMAND, {
      command,
      allowed,
      message: allowed ? 'Command executed' : 'Command blocked'
    }, req);
  }
};

/**
 * Security audit helpers
 */
const auditSecurity = {
  csrfInvalid: (req) => {
    logAuditEvent(AuditEventType.SECURITY_CSRF_INVALID, {
      message: 'Invalid CSRF token detected'
    }, req);
  },

  xssAttempt: (field, value, req) => {
    logAuditEvent(AuditEventType.SECURITY_XSS_ATTEMPT, {
      field,
      suspiciousValue: value.substring(0, 100), // Truncate for safety
      message: 'Potential XSS attempt detected'
    }, req);
  },

  injectionAttempt: (type, field, req) => {
    logAuditEvent(AuditEventType.SECURITY_INJECTION_ATTEMPT, {
      type, // 'sql', 'command', etc.
      field,
      message: `Potential ${type} injection attempt detected`
    }, req);
  },

  unauthorizedAccess: (resource, req) => {
    logAuditEvent(AuditEventType.SECURITY_UNAUTHORIZED_ACCESS, {
      resource,
      message: 'Unauthorized access attempt'
    }, req);
  }
};

/**
 * Middleware to audit failed authentication attempts
 */
function auditFailedAuth() {
  return (req, res, next) => {
    const originalJson = res.json;
    res.json = function(data) {
      if (data && data.success === false && req.path.includes('/login')) {
        auditAuth.loginFailed(
          req.body?.username || 'unknown',
          data.error || 'Unknown error',
          req
        );
      }
      return originalJson.call(this, data);
    };
    next();
  };
}

/**
 * Middleware to audit unauthorized access
 */
function auditUnauthorized() {
  return (req, res, next) => {
    const originalStatus = res.status;
    res.status = function(code) {
      if (code === 401 || code === 403) {
        auditSecurity.unauthorizedAccess(req.originalUrl, req);
      }
      return originalStatus.call(this, code);
    };
    next();
  };
}

module.exports = {
  auditLogger,
  AuditEventType,
  logAuditEvent,
  auditAuth,
  auditTunnel,
  auditSystem,
  auditSecurity,
  // Middleware
  auditFailedAuth,
  auditUnauthorized
};
