/* global document, window, fetch */
/**
 * fetch wrapper for the panel API. Sends the CSRF token on every mutation,
 * parses `{success, error, code}` and redirects to /login on 401.
 */

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export class ApiError extends Error {
  constructor(message, { status = 0, code = 'ERROR', data = null } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

export function csrfToken() {
  const meta = document.querySelector('meta[name="csrf-token"]');
  return meta ? meta.getAttribute('content') || '' : '';
}

export function setCsrfToken(token) {
  const meta = document.querySelector('meta[name="csrf-token"]');
  if (meta && typeof token === 'string' && token) meta.setAttribute('content', token);
}

const FALLBACK = {
  400: 'La petición no es válida',
  403: 'No tienes permiso para esta acción',
  404: 'Recurso no encontrado',
  409: 'Conflicto con el estado actual',
  429: 'Demasiadas peticiones. Espera un momento.',
  500: 'Error interno del servidor',
  501: 'Esta función aún no está disponible',
  502: 'El servidor no respondió correctamente',
  503: 'Servicio no disponible',
};

/**
 * @param {string} path
 * @param {{method?: string, body?: unknown, signal?: AbortSignal, redirectOn401?: boolean}} [opts]
 * @returns {Promise<any>} parsed JSON body on success
 */
export async function api(path, opts = {}) {
  const method = (opts.method || 'GET').toUpperCase();
  const headers = { Accept: 'application/json' };
  if (MUTATING.has(method)) headers['X-CSRF-Token'] = csrfToken();
  let body;
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }

  let res;
  try {
    res = await fetch(path, { method, headers, body, credentials: 'same-origin', cache: 'no-store', signal: opts.signal });
  } catch (err) {
    if (err && err.name === 'AbortError') throw err;
    throw new ApiError('Error de conexión con el servidor', { code: 'NETWORK_ERROR' });
  }

  let data = null;
  const type = res.headers.get('content-type') || '';
  if (type.includes('application/json')) {
    data = await res.json().catch(() => null);
  }

  if (res.status === 401 && opts.redirectOn401 !== false) {
    window.location.assign('/login');
    throw new ApiError((data && data.error) || 'Sesión no iniciada o expirada', { status: 401, code: 'UNAUTHENTICATED' });
  }

  if (!res.ok || (data && data.success === false)) {
    const message = (data && typeof data.error === 'string' && data.error) || FALLBACK[res.status] || `Error ${res.status}`;
    throw new ApiError(message, { status: res.status, code: (data && data.code) || 'ERROR', data });
  }
  return data || {};
}
