'use strict';

/**
 * HTML pages. The dashboard is a single page that loads data from /api and
 * receives live updates over Socket.io.
 *   GET /       -> dashboard (requires session, else 302 /login)
 *   GET /login  -> login form (302 / when already authenticated)
 *   GET /dashboard -> 302 / (compatibility with v1 links)
 * Pages never call services: all data is loaded client-side from /api.
 */

const express = require('express');
const { requireAuth } = require('../middleware/auth');
const { anonymousRateLimiter } = require('../middleware/security');

/**
 * @param {object} deps
 * @param {import('../config').Config} deps.config
 * @param {{windowMs?: number, limit?: number}} [deps.anonRateLimit]
 */
function createPagesRouter(deps) {
  const { config } = deps;
  const router = express.Router();

  // Pages carry the CSRF token and user info: never cache them.
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  router.get('/login', anonymousRateLimiter(deps.anonRateLimit), (req, res) => {
    if (req.session && req.session.authenticated === true) {
      res.redirect(302, '/');
      return;
    }
    res.render('login', { title: 'Iniciar sesión' });
  });

  router.get('/dashboard', (req, res) => res.redirect(302, '/'));

  router.get('/', requireAuth, (req, res) => {
    res.render('dashboard', { title: 'Túneles', panelVersion: config.panelVersion });
  });

  return router;
}

module.exports = { createPagesRouter };
