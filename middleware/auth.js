const session = require('express-session');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const logger = require('../utils/logger');
const { auditAuth } = require('../utils/auditLogger');

/**
 * Authentication middleware for Cloudflare Tunnel Admin Panel
 * Uses environment variables for credentials and session management
 */

// Generate a secure session secret if not provided
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(64).toString('hex');

// Get credentials from environment variables
const ADMIN_USERNAME = process.env.ADMIN_USERNAME || 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';

// Cache hashed password for better performance
let ADMIN_PASSWORD_HASH = null;

// Initialize password hash
async function initPasswordHash() {
  if (!ADMIN_PASSWORD_HASH) {
    // Check if password is already hashed (starts with $2a$ or $2b$)
    if (ADMIN_PASSWORD.startsWith('$2a$') || ADMIN_PASSWORD.startsWith('$2b$')) {
      ADMIN_PASSWORD_HASH = ADMIN_PASSWORD;
      logger.info('Using pre-hashed password from environment');
    } else {
      // Hash plain text password
      ADMIN_PASSWORD_HASH = await bcrypt.hash(ADMIN_PASSWORD, 10);
      logger.warn('Using plain text password - consider using a hashed password in ADMIN_PASSWORD env variable');
    }
  }
  return ADMIN_PASSWORD_HASH;
}

// Initialize on module load
initPasswordHash().catch(err => logger.error('Failed to initialize password hash:', err));

// Session configuration
const sessionConfig = {
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    secure: false, // Set to true if using HTTPS
    httpOnly: true,
    maxAge: 24 * 60 * 60 * 1000 // 24 hours
  }
};

/**
 * Initialize session middleware
 */
function initializeSession() {
  logger.info('Initializing authentication system');
  logger.info(`Admin username configured: ${ADMIN_USERNAME}`);

  if (!process.env.ADMIN_USERNAME || !process.env.ADMIN_PASSWORD) {
    logger.warn('WARNING: Using default credentials! Set ADMIN_USERNAME and ADMIN_PASSWORD environment variables for security.');
  }

  if (!process.env.SESSION_SECRET) {
    logger.warn('WARNING: SESSION_SECRET not set. Generated a random secret. Sessions will be invalidated on restart.');
  }

  return session(sessionConfig);
}

/**
 * Check if user is authenticated
 */
function isAuthenticated(req, res, next) {
  const t = req.t || ((key) => key);
  if (req.session && req.session.authenticated) {
    return next();
  }

  // For API requests, return JSON error
  if (req.path.startsWith('/api/')) {
    return res.status(401).json({
      success: false,
      error: t('errors.authRequired'),
      redirectTo: '/auth/login'
    });
  }
  
  // For regular requests, redirect to login
  res.redirect('/auth/login');
}

/**
 * Authenticate user with credentials
 */
async function authenticateUser(username, password) {
  try {
    // Check username
    if (username !== ADMIN_USERNAME) {
      return false;
    }

    // Ensure password hash is initialized
    const passwordHash = await initPasswordHash();

    // Compare password with hash
    return await bcrypt.compare(password, passwordHash);
  } catch (error) {
    logger.error('Error during authentication:', error);
    return false;
  }
}

/**
 * Login handler
 */
async function handleLogin(req, res) {
  const { username, password } = req.body;
  const t = req.t || ((key, values) => key);

  if (!username || !password) {
    return res.status(400).json({
      success: false,
      error: t('errors.loginRequired')
    });
  }

  try {
    const isAuthenticated = await authenticateUser(username, password);

    if (isAuthenticated) {
      req.session.authenticated = true;
      req.session.username = username;
      req.session.loginTime = new Date().toISOString();

      logger.info(`User authenticated successfully: ${username}`);

      // Audit: Log successful login
      auditAuth.loginSuccess(username, req);

      res.json({
        success: true,
        message: t('login.success'),
        redirectTo: '/'
      });
    } else {
      logger.warn(`Failed login attempt for username: ${username} from IP: ${req.ip}`);

      // Audit: Log failed login
      auditAuth.loginFailed(username, 'Invalid credentials', req);

      res.status(401).json({
        success: false,
        error: t('errors.invalidCredentials')
      });
    }
  } catch (error) {
    logger.error('Login error:', error);

    // Audit: Log failed login with error
    auditAuth.loginFailed(username, error.message, req);

    res.status(500).json({
      success: false,
      error: t('errors.loginUnexpected')
    });
  }
}

/**
 * Logout handler
 */
function handleLogout(req, res) {
  const username = req.session?.username || 'unknown';
  const t = req.t || ((key) => key);

  req.session.destroy((err) => {
    if (err) {
      logger.error('Error destroying session:', err);
      return res.status(500).json({
        success: false,
        error: t('errors.logoutFailed')
      });
    }

    logger.info(`User logged out: ${username}`);

    // Audit: Log logout
    auditAuth.logout(username, req);

    // Clear the session cookie
    res.clearCookie('connect.sid');

    // For API requests
    if (req.path.startsWith('/api/')) {
      return res.json({
        success: true,
        message: t('messages.loggedOut'),
        redirectTo: '/login'
      });
    }

    // For regular requests
    res.redirect('/login');
  });
}

/**
 * Get current session info
 */
function getSessionInfo(req) {
  if (req.session && req.session.authenticated) {
    return {
      authenticated: true,
      username: req.session.username,
      loginTime: req.session.loginTime
    };
  }
  
  return {
    authenticated: false
  };
}

/**
 * Middleware to add session info to all views
 */
function addSessionToViews(req, res, next) {
  res.locals.session = getSessionInfo(req);
  next();
}

/**
 * Check if login page should be accessible
 */
function loginPageAccess(req, res, next) {
  // If already authenticated, redirect to dashboard
  if (req.session && req.session.authenticated) {
    return res.redirect('/');
  }
  next();
}

module.exports = {
  initializeSession,
  isAuthenticated,
  authenticateUser,
  handleLogin,
  handleLogout,
  getSessionInfo,
  addSessionToViews,
  loginPageAccess,
  ADMIN_USERNAME,
  ADMIN_PASSWORD
};
