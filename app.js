// Load environment variables from .env file
require('dotenv').config();

const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const path = require('path');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const csrf = require('csurf');
const xssClean = require('xss-clean');
const rateLimit = require('express-rate-limit');
const logger = require('./utils/logger');
const { auditFailedAuth, auditUnauthorized } = require('./utils/auditLogger');
const { sanitizeInput, detectXSSAttempts, detectCommandInjection } = require('./middleware/sanitize');
const { i18nMiddleware } = require('./utils/i18n');
const startupService = require('./utils/startupService');

// Import authentication middleware
const {
  initializeSession,
  isAuthenticated,
  addSessionToViews
} = require('./middleware/auth');

// Import routes
const tunnelRoutes = require('./routes/tunnels');
const apiRoutes = require('./routes/api');
const authRoutes = require('./routes/auth');
const logsRoutes = require('./routes/logs');
const settingsRoutes = require('./routes/settings');

const app = express();
const server = http.createServer(app);
const io = socketIo(server);

// Security: Helmet.js - Set secure HTTP headers
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'", 'https:'],
      scriptSrc: ["'self'", "'unsafe-inline'", 'https:'], // Allow inline scripts for EJS and trusted CDNs
      styleSrc: ["'self'", "'unsafe-inline'", 'https:'], // Allow inline styles and trusted CDN stylesheets
      imgSrc: ["'self'", "data:", "https:"],
      connectSrc: ["'self'", "ws:", "wss:", 'https:'], // Allow WebSocket connections and HTTPS APIs
      fontSrc: ["'self'", 'https:', 'data:'],
      objectSrc: ["'none'"],
      mediaSrc: ["'self'"],
      frameSrc: ["'none'"]
    }
  },
  hsts: {
    maxAge: 31536000, // 1 year
    includeSubDomains: true,
    preload: true
  },
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  // Disable opener/agent clustering headers when served from non-trustworthy HTTP origins to avoid browser warnings
  crossOriginOpenerPolicy: false,
  originAgentCluster: false
}));

// Security: XSS Clean - Sanitize user input
app.use(xssClean());

// Parse cookies (required for CSRF)
app.use(cookieParser());

// Body parsing middleware
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Initialize session middleware for authentication
app.use(initializeSession());

// Internationalization middleware
app.use(i18nMiddleware);

// Security: Input sanitization middleware
app.use(sanitizeInput());

// Security: Detect XSS attempts
app.use(detectXSSAttempts());

// Security: Detect command injection attempts
app.use(detectCommandInjection());

// Audit: Log failed authentication attempts
app.use(auditFailedAuth());

// Audit: Log unauthorized access attempts
app.use(auditUnauthorized());

// Add session info to all views
app.use(addSessionToViews);

// Rate limiting for authentication routes
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 5, // 5 requests per window
  message: 'rate-limited',
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    const { auditAuth } = require('./utils/auditLogger');
    auditAuth.rateLimited(req);
    res.status(429).json({
      success: false,
      error: req.t('errors.rateLimitAuth')
    });
  }
});

// Rate limiting for API routes
const apiLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute
  max: 100, // 100 requests per minute
  message: 'rate-limited',
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    res.status(429).json({
      success: false,
      error: req.t('errors.rateLimitApi')
    });
  }
});

// Static files middleware
app.use(express.static(path.join(__dirname, 'public')));

// View engine setup
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// CSRF Protection setup
// Note: CSRF is disabled for API routes that use tokens
const csrfProtection = csrf({
  cookie: {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'strict'
  }
});

// Make io available to routes
app.use((req, res, next) => {
  req.io = io;
  next();
});

// Add CSRF token to all views
app.use((req, res, next) => {
  // Skip CSRF for API routes (they should use other auth methods)
  if (req.path.startsWith('/api/')) {
    return next();
  }

  // Generate CSRF token for views
  csrfProtection(req, res, (err) => {
    if (err) {
      // Log CSRF error
      const { auditSecurity } = require('./utils/auditLogger');
      if (err.code === 'EBADCSRFTOKEN') {
        auditSecurity.csrfInvalid(req);
        logger.warn('CSRF token validation failed', {
          ip: req.ip,
          url: req.url
        });
        return res.status(403).json({
          success: false,
          error: req.t('errors.csrfInvalid')
        });
      }
      return next(err);
    }

    // Make CSRF token available to views
    res.locals.csrfToken = req.csrfToken();
    next();
  });
});

// Authentication routes (public) with rate limiting
app.use('/auth', authLimiter, authRoutes);

// Protected routes (require authentication)
app.use('/settings', isAuthenticated, settingsRoutes);
app.use('/logs', isAuthenticated, logsRoutes);
app.use('/api', isAuthenticated, apiLimiter, apiRoutes);
app.use('/', isAuthenticated, tunnelRoutes);

// Socket.io connection handling
io.on('connection', (socket) => {
  logger.info(`Client connected: ${socket.id}`);

  // Handle tunnel log streaming
  socket.on('start-logs', (data) => {
    const { tunnelName } = data;
    if (tunnelName) {
      const TunnelController = require('./controllers/tunnelController');
      const controller = new TunnelController();
      controller.streamTunnelLogs(socket, tunnelName);
    }
  });

  // Terminal WebSocket handling
  const WebTerminal = require('./utils/terminal');
  let terminal = null;

  socket.on('terminal-start', () => {
    if (terminal) {
      terminal.kill();
    }
    terminal = new WebTerminal(socket);
    terminal.start();
  });

  socket.on('terminal-input', (data) => {
    if (terminal) {
      terminal.sendInput(data.input);
    }
  });

  socket.on('terminal-resize', (data) => {
    if (terminal) {
      terminal.resize(data.cols, data.rows);
    }
  });

  socket.on('terminal-auth', () => {
    if (terminal) {
      terminal.authenticateCloudflared();
    }
  });

  socket.on('terminal-kill', () => {
    if (terminal) {
      terminal.kill();
      terminal = null;
    }
  });

  // Real-time log streaming
  const logMonitor = require('./utils/logMonitor');
  let logStream = null;

  socket.on('stream-log', (data) => {
    const { category, name } = data;

    if (logStream) {
      logStream.kill();
    }

    // Find the log file
    logMonitor.getAvailableLogFiles().then(files => {
      const logFile = files.find(
        log => log.category === category && log.name === name
      );

      if (logFile) {
        logStream = logMonitor.streamLog(logFile.path, (error, line) => {
          if (error) {
            socket.emit('log-stream-error', { error: error.message });
          } else {
            socket.emit('log-stream-data', { line });
          }
        });
      } else {
        socket.emit('log-stream-error', { error: 'Log file not found' });
      }
    });
  });

  socket.on('stop-stream-log', () => {
    if (logStream) {
      logStream.kill();
      logStream = null;
    }
  });

  socket.on('disconnect', () => {
    logger.info(`Client disconnected: ${socket.id}`);
    if (terminal) {
      terminal.kill();
      terminal = null;
    }
    if (logStream) {
      logStream.kill();
      logStream = null;
    }
  });
});

// Error handling middleware
app.use((err, req, res, next) => {
  // Log error with audit trail
  logger.error('Unhandled error:', {
    error: err.message,
    stack: err.stack,
    url: req.url,
    method: req.method,
    ip: req.ip,
    user: req.session?.username || 'anonymous'
  });

  // Special handling for CSRF errors
    if (err.code === 'EBADCSRFTOKEN') {
      const { auditSecurity } = require('./utils/auditLogger');
      auditSecurity.csrfInvalid(req);
      return res.status(403).json({
        success: false,
        error: req.t('errors.csrfInvalid')
      });
    }

  // Don't leak error details in production
  const isDevelopment = process.env.NODE_ENV !== 'production';

  // Send appropriate response based on request type
  if (req.xhr || req.path.startsWith('/api/')) {
    // JSON response for API requests
    res.status(err.status || 500).json({
      success: false,
      error: isDevelopment ? err.message : req.t('errors.internal'),
      ...(isDevelopment && { stack: err.stack })
    });
  } else {
    // Render error page for regular requests
    res.status(err.status || 500).render('error', {
      title: req.t('errors.title'),
      error: isDevelopment ? err : { message: req.t('errors.generic') },
      status: err.status || 500
    });
  }
});

// 404 handler
app.use((req, res) => {
  res.status(404).render('404', { title: req.t('errors.notFound') });
});

const PORT = process.env.PORT || 3033;
server.listen(PORT, () => {
  logger.info(`Cloudflare Tunnel Admin Panel running on port ${PORT}`);
  logger.info(`Access the panel at: http://localhost:${PORT}`);
  logger.info(`Environment: ${process.env.NODE_ENV || 'development'}`);

  // Install and start the system startup service when available so auto-started tunnels survive reboots
  startupService.ensureService().catch((error) => {
    logger.warn('Could not ensure startup service', { error: error.message });
  });
});

module.exports = { app, io };
