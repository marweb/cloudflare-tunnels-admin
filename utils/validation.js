const Joi = require('joi');

/**
 * Validation schemas for Cloudflare Tunnel Admin Panel
 */

// Tunnel name validation (alphanumeric, hyphens, underscores only)
const tunnelNameSchema = Joi.string()
  .pattern(/^[a-zA-Z0-9-_]+$/)
  .min(1)
  .max(63)
  .required()
  .messages({
    'string.pattern.base': 'Tunnel name can only contain letters, numbers, hyphens, and underscores',
    'string.min': 'Tunnel name must be at least 1 character long',
    'string.max': 'Tunnel name cannot exceed 63 characters'
  });

// Hostname validation (valid domain format)
const hostnameSchema = Joi.string()
  .pattern(/^[a-zA-Z0-9]([a-zA-Z0-9\-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9\-]{0,61}[a-zA-Z0-9])?)*$/)
  .required()
  .messages({
    'string.pattern.base': 'Invalid hostname format'
  });

// Port validation (1-65535)
const portSchema = Joi.number()
  .integer()
  .min(1)
  .max(65535)
  .required()
  .messages({
    'number.min': 'Port must be at least 1',
    'number.max': 'Port cannot exceed 65535',
    'number.base': 'Port must be a valid number'
  });

// Create tunnel schema
const createTunnelSchema = Joi.object({
  name: tunnelNameSchema,
  hostname: hostnameSchema,
  port: portSchema,
  fallback: Joi.string().uri().optional().allow('', null),
  autoStart: Joi.boolean().optional().default(false)
});

// Toggle auto-start schema
const toggleAutoStartSchema = Joi.object({
  enabled: Joi.boolean().required().messages({
    'any.required': 'enabled field is required',
    'boolean.base': 'enabled must be a boolean value'
  })
});

// Login credentials schema
const loginSchema = Joi.object({
  username: Joi.string().min(3).max(50).required().messages({
    'string.min': 'Username must be at least 3 characters long',
    'string.max': 'Username cannot exceed 50 characters'
  }),
  password: Joi.string().min(3).required().messages({
    'string.min': 'Password must be at least 3 characters long'
  })
});

// Terminal command schema
const terminalCommandSchema = Joi.object({
  command: Joi.string().required().messages({
    'any.required': 'Command is required',
    'string.empty': 'Command cannot be empty'
  })
});

// Logs query schema
const logsQuerySchema = Joi.object({
  lines: Joi.number().integer().min(1).max(1000).optional().default(50)
});

/**
 * Validation middleware factory
 * @param {Joi.Schema} schema - The Joi schema to validate against
 * @param {string} property - The property to validate ('body', 'query', 'params')
 * @returns {Function} Express middleware function
 */
function validate(schema, property = 'body') {
  return (req, res, next) => {
    const { error, value } = schema.validate(req[property], {
      abortEarly: false,
      stripUnknown: true
    });

    if (error) {
      const errors = error.details.map(detail => ({
        field: detail.path.join('.'),
        message: detail.message
      }));

      return res.status(400).json({
        success: false,
        error: 'Validation failed',
        details: errors
      });
    }

    // Replace the property with validated and sanitized value
    req[property] = value;
    next();
  };
}

module.exports = {
  schemas: {
    createTunnel: createTunnelSchema,
    toggleAutoStart: toggleAutoStartSchema,
    login: loginSchema,
    terminalCommand: terminalCommandSchema,
    logsQuery: logsQuerySchema
  },
  validate
};
