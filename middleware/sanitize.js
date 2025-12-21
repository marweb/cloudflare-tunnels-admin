const { body, validationResult } = require('express-validator');
const logger = require('../utils/logger');
const { auditSecurity } = require('../utils/auditLogger');

/**
 * Input Sanitization Middleware
 * Provides additional sanitization beyond Joi validation
 */

/**
 * Check for common XSS patterns
 */
const XSS_PATTERNS = [
  /<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi,
  /javascript:/gi,
  /on\w+\s*=/gi, // Event handlers like onclick=
  /<iframe/gi,
  /<object/gi,
  /<embed/gi,
  /eval\(/gi,
  /expression\(/gi
];

/**
 * Check for command injection patterns
 */
const COMMAND_INJECTION_PATTERNS = [
  /[;&|`$()]/g,
  /\.\.\//g, // Path traversal
  /~\//g,
  /\/etc\//gi,
  /\/proc\//gi,
  /\/sys\//gi
];

/**
 * Detect potential XSS in string
 */
function detectXSS(value) {
  if (typeof value !== 'string') return false;

  return XSS_PATTERNS.some(pattern => pattern.test(value));
}

/**
 * Detect potential command injection
 */
function detectCommandInjection(value) {
  if (typeof value !== 'string') return false;

  return COMMAND_INJECTION_PATTERNS.some(pattern => pattern.test(value));
}

/**
 * Sanitize string by removing dangerous characters
 */
function sanitizeString(str) {
  if (typeof str !== 'string') return str;

  // Remove null bytes
  str = str.replace(/\0/g, '');

  // Trim whitespace
  str = str.trim();

  return str;
}

/**
 * Deep sanitize object recursively
 */
function deepSanitize(obj) {
  if (typeof obj === 'string') {
    return sanitizeString(obj);
  }

  if (Array.isArray(obj)) {
    return obj.map(item => deepSanitize(item));
  }

  if (obj !== null && typeof obj === 'object') {
    const sanitized = {};
    for (const [key, value] of Object.entries(obj)) {
      sanitized[key] = deepSanitize(value);
    }
    return sanitized;
  }

  return obj;
}

/**
 * Middleware to sanitize request body, query, and params
 */
function sanitizeInput() {
  return (req, res, next) => {
    try {
      // Sanitize body
      if (req.body) {
        req.body = deepSanitize(req.body);
      }

      // Sanitize query
      if (req.query) {
        req.query = deepSanitize(req.query);
      }

      // Sanitize params
      if (req.params) {
        req.params = deepSanitize(req.params);
      }

      next();
    } catch (error) {
      logger.error('Sanitization error:', error);
      next(error);
    }
  };
}

/**
 * Middleware to detect and block XSS attempts
 */
function detectXSSAttempts() {
  return (req, res, next) => {
    try {
      const checkObject = (obj, objName) => {
        if (!obj) return false;

        for (const [key, value] of Object.entries(obj)) {
          if (typeof value === 'string' && detectXSS(value)) {
            logger.warn(`XSS attempt detected in ${objName}.${key}`, {
              value: value.substring(0, 100),
              ip: req.ip
            });

            auditSecurity.xssAttempt(key, value, req);

            return true;
          }
        }
        return false;
      };

      // Check body, query, and params
      if (checkObject(req.body, 'body') ||
          checkObject(req.query, 'query') ||
          checkObject(req.params, 'params')) {

        return res.status(400).json({
          success: false,
          error: 'Invalid input detected. Potential XSS attempt blocked.'
        });
      }

      next();
    } catch (error) {
      logger.error('XSS detection error:', error);
      next(error);
    }
  };
}

/**
 * Middleware to detect command injection attempts
 */
function detectCommandInjection() {
  return (req, res, next) => {
    try {
      const checkObject = (obj, objName) => {
        if (!obj) return false;

        for (const [key, value] of Object.entries(obj)) {
          if (typeof value === 'string' && detectCommandInjection(value)) {
            logger.warn(`Command injection attempt detected in ${objName}.${key}`, {
              value: value.substring(0, 100),
              ip: req.ip
            });

            auditSecurity.injectionAttempt('command', key, req);

            return true;
          }
        }
        return false;
      };

      // Only check specific fields that might be used in commands
      const sensitiveFields = ['command', 'name', 'hostname'];
      const shouldCheck = (obj) => {
        if (!obj) return false;
        return sensitiveFields.some(field => field in obj);
      };

      if ((shouldCheck(req.body) && checkObject(req.body, 'body')) ||
          (shouldCheck(req.query) && checkObject(req.query, 'query')) ||
          (shouldCheck(req.params) && checkObject(req.params, 'params'))) {

        return res.status(400).json({
          success: false,
          error: 'Invalid input detected. Potential command injection blocked.'
        });
      }

      next();
    } catch (error) {
      logger.error('Command injection detection error:', error);
      next(error);
    }
  };
}

/**
 * Express-validator sanitization chains for common fields
 */
const sanitizationRules = {
  // Tunnel name: alphanumeric, hyphens, underscores only
  tunnelName: [
    body('name')
      .trim()
      .escape()
      .blacklist('<>&"\'')
  ],

  // Hostname: basic sanitization
  hostname: [
    body('hostname')
      .trim()
      .toLowerCase()
      .blacklist('<>&"\'`$;|')
  ],

  // Port: ensure it's a number
  port: [
    body('port')
      .toInt()
  ],

  // Username: basic sanitization
  username: [
    body('username')
      .trim()
      .escape()
      .blacklist('<>&"\'`$;|')
  ],

  // Password: no sanitization (preserve special chars)
  password: [
    body('password')
      .trim()
  ]
};

/**
 * Apply sanitization rules
 */
function applySanitization(rules) {
  return [...rules, (req, res, next) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      logger.warn('Sanitization validation errors:', errors.array());
    }
    next();
  }];
}

module.exports = {
  sanitizeInput,
  detectXSSAttempts,
  detectCommandInjection,
  sanitizeString,
  deepSanitize,
  sanitizationRules,
  applySanitization
};
