'use strict';

/**
 * createApp(deps) -> Express app. All collaborators are injected so tests
 * can build an app with fakes. The session middleware instance is exposed
 * via `app.get('sessionMiddleware')` so Socket.io can share it.
 */

const path = require('node:path');
const express = require('express');
const { securityHeaders, apiRateLimiter } = require('./middleware/security');
const { createSessionMiddleware, sessionLocals } = require('./middleware/auth');
const { csrfProtection } = require('./middleware/csrf');
const { notFoundHandler, createErrorHandler } = require('./middleware/errors');
const { createAuthRouter } = require('./routes/auth');
const { createApiRouter } = require('./routes/api');
const { createPagesRouter } = require('./routes/pages');

const ROOT = path.join(__dirname, '..');

/**
 * @param {object} deps
 * @param {import('./config').Config} deps.config
 * @param {ReturnType<import('./lib/logger').createLogger>} deps.logger
 * @param {import('./services/tunnelService').TunnelService} [deps.tunnelService]
 * @param {import('express-session').Store} [deps.sessionStore] defaults to memorystore
 * @param {{windowMs?: number, limit?: number}} [deps.loginRateLimit]
 * @param {{windowMs?: number, limit?: number}} [deps.apiRateLimit]
 * @param {{windowMs?: number, limit?: number}} [deps.anonRateLimit] GET /login and GET /auth/csrf
 * @returns {import('express').Express}
 */
function createApp(deps) {
  const { config, logger } = deps;
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  app.set('view engine', 'ejs');
  app.set('views', path.join(ROOT, 'views'));
  if (config.isProduction) app.enable('view cache');

  app.locals.panelVersion = config.panelVersion;
  app.locals.assetVersion = config.panelVersion; // cache-busting query for static assets

  app.use(securityHeaders());

  // Static assets: served before the session so they never create sessions.
  app.use(
    express.static(path.join(ROOT, 'public'), {
      index: false,
      dotfiles: 'ignore',
      etag: true,
      maxAge: config.isProduction ? '1h' : 0,
      // Code and styles must always be revalidated (cheap 304 via ETag): the
      // ES modules import each other without a version query, so a blind
      // max-age could mix old and new modules after a redeploy.
      setHeaders: (res, filePath) => {
        if (/\.(mjs|js|css)$/i.test(filePath)) res.setHeader('Cache-Control', 'no-cache');
      },
    }),
  );

  const { middleware: sessionMiddleware, store } = createSessionMiddleware(config, { store: deps.sessionStore });
  app.set('sessionMiddleware', sessionMiddleware);
  app.set('sessionStore', store);

  app.use(express.json({ limit: '100kb', strict: true }));
  app.use(sessionMiddleware);
  app.use(sessionLocals);
  app.use(csrfProtection);

  app.use('/auth', createAuthRouter(deps));
  app.use('/api', apiRateLimiter(deps.apiRateLimit), createApiRouter(deps));
  app.use('/', createPagesRouter(deps));

  app.use(notFoundHandler);
  app.use(createErrorHandler(logger));

  return app;
}

module.exports = { createApp };
