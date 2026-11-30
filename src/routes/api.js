'use strict';

/**
 * /api router. Everything after `router.use(requireAuth)` needs a session.
 * Success: `{success:true, ...}`. Errors go through `next(err)` with an
 * AppError (see middleware/errors.js) -> `{success:false, error, code}`.
 *
 *   GET    /api/health                    (public)
 *   GET    /api/system
 *   GET    /api/tunnels
 *   GET    /api/tunnels/:name
 *   POST   /api/tunnels                   {name, ingress, autoStart, overwriteDns?}
 *   PUT    /api/tunnels/:name/ingress     {ingress, overwriteDns?}
 * `overwriteDns: true` is only sent by the UI after the user confirmed that an
 * existing DNS record (409 DNS_RECORD_EXISTS) may be replaced.
 *   POST   /api/tunnels/:name/start|stop|restart
 *   POST   /api/tunnels/:name/autostart   {enabled:boolean}
 *   POST   /api/tunnels/:name/deploy
 *   DELETE /api/tunnels/:name             {confirm:"<name>"}
 *   GET    /api/tunnels/:name/logs?lines=
 */

const express = require('express');
const { requireAuth } = require('../middleware/auth');
const { AppError, asyncHandler } = require('../middleware/errors');
const { assertTunnelName, assertIngress, parseLogLines } = require('../lib/validation');

function overwriteFlag(v) {
  if (v === undefined) return false;
  if (typeof v !== 'boolean') {
    throw new AppError('overwriteDns debe ser verdadero o falso', { status: 400, code: 'VALIDATION_ERROR' });
  }
  return v;
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function body(req) {
  if (req.body === undefined || req.body === null) return {};
  if (!isPlainObject(req.body)) {
    throw new AppError('El cuerpo de la petición debe ser un objeto JSON', { status: 400, code: 'VALIDATION_ERROR' });
  }
  return req.body;
}

/**
 * @param {object} deps
 * @param {import('../config').Config} deps.config
 * @param {ReturnType<import('../lib/logger').createLogger>} deps.logger
 * @param {import('../services/tunnelService').TunnelService} [deps.tunnelService]
 * @returns {import('express').Router}
 */
function createApiRouter(deps) {
  const router = express.Router();

  // Public, cheap, no Docker calls: used by the container HEALTHCHECK.
  router.get('/health', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true });
  });

  router.use(requireAuth);
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  const svc = () => {
    if (!deps.tunnelService) {
      throw new AppError('El servicio de túneles no está disponible', { status: 503, code: 'SERVICE_UNAVAILABLE' });
    }
    return deps.tunnelService;
  };

  // Validate :name once for every route that has it.
  router.param('name', (req, res, next, value) => {
    try {
      assertTunnelName(value);
      next();
    } catch (err) {
      next(err);
    }
  });

  router.get(
    '/system',
    asyncHandler(async (req, res) => {
      const info = await svc().getSystemInfo();
      res.json({ success: true, ...info });
    }),
  );

  router.get(
    '/tunnels',
    asyncHandler(async (req, res) => {
      res.json({ success: true, tunnels: await svc().listTunnels() });
    }),
  );

  router.post(
    '/tunnels',
    asyncHandler(async (req, res) => {
      const b = body(req);
      const name = assertTunnelName(b.name);
      const ingress = assertIngress(b.ingress);
      const autoStart = b.autoStart === undefined ? true : b.autoStart;
      if (typeof autoStart !== 'boolean') {
        throw new AppError('autoStart debe ser verdadero o falso', { status: 400, code: 'VALIDATION_ERROR' });
      }
      const overwriteDns = overwriteFlag(b.overwriteDns);
      const result = await svc().createTunnel({ name, ingress, autoStart, overwriteDns });
      res.status(201).json({ success: true, ...result });
    }),
  );

  router.get(
    '/tunnels/:name',
    asyncHandler(async (req, res) => {
      res.json({ success: true, tunnel: await svc().getTunnel(req.params.name) });
    }),
  );

  router.put(
    '/tunnels/:name/ingress',
    asyncHandler(async (req, res) => {
      const b = body(req);
      const ingress = assertIngress(b.ingress);
      const result = await svc().updateIngress(req.params.name, ingress, { overwriteDns: overwriteFlag(b.overwriteDns) });
      res.json({ success: true, ...result });
    }),
  );

  for (const action of ['start', 'stop', 'restart']) {
    router.post(
      `/tunnels/:name/${action}`,
      asyncHandler(async (req, res) => {
        res.json({ success: true, tunnel: await svc()[action](req.params.name) });
      }),
    );
  }

  router.post(
    '/tunnels/:name/autostart',
    asyncHandler(async (req, res) => {
      const { enabled } = body(req);
      if (typeof enabled !== 'boolean') {
        throw new AppError('El campo "enabled" debe ser verdadero o falso', { status: 400, code: 'VALIDATION_ERROR' });
      }
      res.json({ success: true, tunnel: await svc().setAutoStart(req.params.name, enabled) });
    }),
  );

  router.post(
    '/tunnels/:name/deploy',
    asyncHandler(async (req, res) => {
      res.json({ success: true, tunnel: await svc().deploy(req.params.name) });
    }),
  );

  router.delete(
    '/tunnels/:name',
    asyncHandler(async (req, res) => {
      const { confirm } = body(req);
      if (typeof confirm !== 'string' || confirm !== req.params.name) {
        throw new AppError(`Para eliminar escribe exactamente el nombre del túnel: ${req.params.name}`, {
          status: 400,
          code: 'CONFIRM_MISMATCH',
        });
      }
      const result = await svc().deleteTunnel(req.params.name, confirm);
      res.json({ success: true, ...result });
    }),
  );

  router.get(
    '/tunnels/:name/logs',
    asyncHandler(async (req, res) => {
      const lines = parseLogLines(req.query.lines);
      res.json({ success: true, logs: await svc().getLogs(req.params.name, lines) });
    }),
  );

  return router;
}

module.exports = { createApiRouter };
