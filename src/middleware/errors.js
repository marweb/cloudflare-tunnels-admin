'use strict';

/**
 * Error types and the final Express handlers.
 * API error shape: {success:false, error:"mensaje en español", code:"CODIGO"}.
 * Stacks and internal messages are never sent to the client.
 */

class AppError extends Error {
  /**
   * @param {string} message user-facing message, in Spanish
   * @param {object} [opts]
   * @param {number} [opts.status=500]
   * @param {string} [opts.code='INTERNAL_ERROR']
   * @param {object} [opts.details] extra JSON-safe fields merged into the API response
   * @param {Error}  [opts.cause]
   */
  constructor(message, opts = {}) {
    super(message, opts.cause ? { cause: opts.cause } : undefined);
    this.name = 'AppError';
    this.status = opts.status ?? 500;
    this.code = opts.code ?? 'INTERNAL_ERROR';
    this.details = opts.details;
    this.expose = true;
  }
}

const badRequest = (message, code = 'VALIDATION_ERROR', details) =>
  new AppError(message, { status: 400, code, details });
const notFound = (message = 'Recurso no encontrado', code = 'NOT_FOUND') =>
  new AppError(message, { status: 404, code });
const conflict = (message, code = 'CONFLICT') => new AppError(message, { status: 409, code });
const notImplemented = (what = 'Esta función') =>
  new AppError(`${what} aún no está implementada`, { status: 501, code: 'NOT_IMPLEMENTED' });

/** Wrap an async route handler so rejections reach the error handler. */
const asyncHandler = (fn) => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch(next);
};

const isApiRequest = (req) => req.originalUrl === '/api' || req.originalUrl.startsWith('/api/');

/** Body-parser and other well-known errors -> AppError. */
function normalizeError(err) {
  if (err instanceof AppError) return err;
  if (err && err.type === 'entity.parse.failed') {
    return new AppError('El cuerpo de la petición no es JSON válido', { status: 400, code: 'INVALID_JSON' });
  }
  if (err && err.type === 'entity.too.large') {
    return new AppError('El cuerpo de la petición es demasiado grande', { status: 413, code: 'PAYLOAD_TOO_LARGE' });
  }
  if (err && (err.type === 'encoding.unsupported' || err.type === 'charset.unsupported')) {
    return new AppError('Codificación no soportada', { status: 415, code: 'UNSUPPORTED_ENCODING' });
  }
  return null;
}

/**
 * Error pages do not need a CSRF token: avoid creating an anonymous session
 * (Express reads every res.locals getter when rendering) for each 404.
 */
function skipNewCsrfSession(req, res) {
  if (req.session && typeof req.session.csrfToken === 'string') return;
  Object.defineProperty(res.locals, 'csrfToken', { configurable: true, enumerable: true, value: '' });
}

function notFoundHandler(req, res) {
  if (isApiRequest(req)) {
    res.status(404).json({ success: false, error: 'Recurso no encontrado', code: 'NOT_FOUND' });
    return;
  }
  skipNewCsrfSession(req, res);
  res.status(404).render('404', { title: 'Página no encontrada' });
}

/** @param {{error: Function}} logger */
function createErrorHandler(logger) {
  // eslint-disable-next-line no-unused-vars
  return function errorHandler(err, req, res, next) {
    const known = normalizeError(err);
    const status = known ? known.status : 500;
    const code = known ? known.code : 'INTERNAL_ERROR';
    const message = known ? known.message : 'Error interno del servidor';

    if (status >= 500) {
      logger.error(`${req.method} ${req.originalUrl} -> ${status}`, {
        error: err && err.message,
        code: err && err.code,
        stack: err && err.stack,
      });
    }

    if (res.headersSent) {
      res.end();
      return;
    }
    if (isApiRequest(req) || req.originalUrl.startsWith('/auth/') || req.accepts(['html', 'json']) === 'json') {
      const body = { success: false, error: message, code };
      if (known && known.details) Object.assign(body, known.details);
      res.status(status).json(body);
      return;
    }
    skipNewCsrfSession(req, res);
    res.status(status).render('error', { title: 'Error', status, message });
  };
}

module.exports = {
  AppError,
  badRequest,
  notFound,
  conflict,
  notImplemented,
  asyncHandler,
  isApiRequest,
  notFoundHandler,
  createErrorHandler,
};
