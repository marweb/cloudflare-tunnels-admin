// Load environment variables from .env file
require('dotenv').config();

const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const path = require('path');
const rateLimit = require('express-rate-limit');
const logger = require('./utils/logger');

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

const app = express();
const server = http.createServer(app);
const io = socketIo(server);

// Middleware
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Initialize session middleware for authentication
app.use(initializeSession());

// Add session info to all views
app.use(addSessionToViews);

// Rate limiting for authentication routes
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 5, // 5 requests per window
  message: 'Too many login attempts, please try again later',
  standardHeaders: true,
  legacyHeaders: false,
});

// Static files middleware
app.use(express.static(path.join(__dirname, 'public')));

// View engine setup
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// Make io available to routes
app.use((req, res, next) => {
  req.io = io;
  next();
});

// Authentication routes (public) with rate limiting
app.use('/auth', authLimiter, authRoutes);

// Protected routes (require authentication)
app.use('/', isAuthenticated, tunnelRoutes);
app.use('/api', isAuthenticated, apiRoutes);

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

  socket.on('disconnect', () => {
    logger.info(`Client disconnected: ${socket.id}`);
    if (terminal) {
      terminal.kill();
      terminal = null;
    }
  });
});

// Error handling middleware
app.use((err, req, res, next) => {
  logger.error('Unhandled error:', {
    error: err.message,
    stack: err.stack,
    url: req.url,
    method: req.method
  });

  // Don't leak error details in production
  const isDevelopment = process.env.NODE_ENV !== 'production';

  res.status(err.status || 500).json({
    success: false,
    error: isDevelopment ? err.message : 'Internal server error',
    ...(isDevelopment && { stack: err.stack })
  });
});

// 404 handler
app.use((req, res) => {
  res.status(404).render('404', { title: 'Page Not Found' });
});

const PORT = process.env.PORT || 3033;
server.listen(PORT, () => {
  logger.info(`Cloudflare Tunnel Admin Panel running on port ${PORT}`);
  logger.info(`Access the panel at: http://localhost:${PORT}`);
  logger.info(`Environment: ${process.env.NODE_ENV || 'development'}`);
});

module.exports = { app, io };
