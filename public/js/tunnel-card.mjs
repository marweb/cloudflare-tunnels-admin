/**
 * Tunnel card: built once from <template id="tpl-tunnel-card"> and then
 * patched in place on every update (keeps focus, avoids re-layout).
 */
import { fromTemplate, h, icon, refs, setText } from './lib/dom.mjs';
import { STATUS_LABELS, formatNumber, shortUuid, uptime } from './lib/format.mjs';
import { isHostname } from './lib/validate.mjs';

const VISIBLE_ROUTES = 3;

/** Which actions make sense for each status. */
const ACTIONS = {
  running: ['stop', 'restart', 'logs', 'edit', 'delete'],
  restarting: ['stop', 'logs', 'edit', 'delete'],
  stopped: ['start', 'restart', 'logs', 'edit', 'delete'],
  error: ['start', 'restart', 'logs', 'edit', 'delete'],
  not_deployed: ['deploy', 'edit', 'delete'],
};

export function createCard(tunnel) {
  const el = fromTemplate('tpl-tunnel-card');
  const r = refs(el);
  const card = { el, r, sig: '', expanded: false, tunnel: null };
  el.dataset.name = tunnel.name;
  const headingId = `tunnel-${tunnel.name}`;
  r.name.id = headingId;
  el.setAttribute('aria-labelledby', headingId);
  r.actions.setAttribute('aria-label', `Acciones de ${tunnel.name}`);
  for (const btn of r.actions.querySelectorAll('[data-action]')) {
    const label = btn.title || btn.textContent.trim();
    btn.setAttribute('aria-label', `${label} ${tunnel.name}`);
  }
  r.autostart.setAttribute('aria-label', `Auto-arranque de ${tunnel.name}`);
  updateCard(card, tunnel, false);
  return card;
}

function routeItem(rule, extra) {
  const host = rule.hostname || '';
  const hostEl = isHostname(host)
    ? h(
        'a',
        { class: 'route__host', href: `https://${host}`, target: '_blank', rel: 'noopener noreferrer', title: `Abrir https://${host}` },
        icon('globe', 'icon--sm'),
        h('span', { text: host }),
      )
    : h('span', { class: 'route__host' }, h('span', { text: host || '(sin hostname)' }));
  return h(
    'li',
    { class: extra ? 'route is-extra' : 'route' },
    hostEl,
    rule.service ? [h('span', { class: 'route__arrow', attrs: { 'aria-hidden': 'true' } }, icon('arrow-right', 'icon--sm')), h('span', { class: 'route__service', text: rule.service, title: rule.service })] : null,
  );
}

function renderRoutes(card, tunnel) {
  const rules = Array.isArray(tunnel.ingress) && tunnel.ingress.length
    ? tunnel.ingress.filter((x) => x && x.hostname)
    : (tunnel.hostnames || []).map((hostname) => ({ hostname, service: '' }));
  const sig = JSON.stringify(rules);
  if (sig === card.sig) return;
  card.sig = sig;
  const list = card.r.routes;
  list.replaceChildren();
  if (rules.length === 0) {
    list.append(h('li', { class: 'route muted', text: 'Sin rutas configuradas' }));
    return;
  }
  rules.forEach((rule, i) => list.append(routeItem(rule, i >= VISIBLE_ROUTES)));
  if (rules.length > VISIBLE_ROUTES) {
    const more = rules.length - VISIBLE_ROUTES;
    const btn = h('button', { type: 'button', class: 'routes__more', attrs: { 'aria-expanded': String(card.expanded) } });
    const label = () => setText(btn, card.expanded ? 'Ver menos' : `Ver ${more} más`);
    label();
    btn.addEventListener('click', () => {
      card.expanded = !card.expanded;
      list.classList.toggle('is-expanded', card.expanded);
      btn.setAttribute('aria-expanded', String(card.expanded));
      label();
    });
    list.classList.toggle('is-expanded', card.expanded);
    list.append(h('li', {}, btn));
  }
}

/**
 * @param {object} card
 * @param {object} tunnel Tunnel from the API contract
 * @param {boolean} busy an action is in flight for this tunnel
 */
export function updateCard(card, tunnel, busy) {
  const { el, r } = card;
  card.tunnel = tunnel;
  const status = STATUS_LABELS[tunnel.status] ? tunnel.status : 'error';
  if (el.dataset.status !== status) el.dataset.status = status;

  setText(r.name, tunnel.name);
  setText(r.uuidText, tunnel.uuid ? shortUuid(tunnel.uuid) : 'sin UUID');
  r.uuid.disabled = !tunnel.uuid;
  r.uuid.title = tunnel.uuid ? `Copiar UUID ${tunnel.uuid}` : '';
  r.uuid.setAttribute('aria-label', tunnel.uuid ? `Copiar UUID de ${tunnel.name}` : 'Sin UUID');

  const badgeClass = `badge badge--${status}`;
  if (r.status.className !== badgeClass) r.status.className = badgeClass;
  setText(r.status, STATUS_LABELS[status]);

  renderRoutes(card, tunnel);

  const running = status === 'running';
  const conns = tunnel.connections;
  setText(r.connections, typeof conns === 'number' ? formatNumber(conns) : '—');
  const connTone = running && typeof conns === 'number' ? (conns > 0 ? 'ok' : 'warn') : '';
  if ((r.connections.dataset.tone || '') !== connTone) {
    if (connTone) r.connections.dataset.tone = connTone;
    else delete r.connections.dataset.tone;
  }
  r.connections.title = running && conns === 0 ? 'Sin conexiones con Cloudflare' : '';
  setText(r.uptime, running ? uptime(tunnel.startedAt) : '—');
  setText(r.restarts, typeof tunnel.restartCount === 'number' ? formatNumber(tunnel.restartCount) : '—');

  r.autostart.checked = Boolean(tunnel.autoStart);
  r.autostart.disabled = busy || status === 'not_deployed';
  r.autostartLabel.title = status === 'not_deployed' ? 'Despliega el túnel para activar el auto-arranque' : 'Arrancar con el servidor';
  // Docker `unless-stopped` does not restart a container that was stopped by hand.
  const manualStop = status === 'stopped' && Boolean(tunnel.autoStart);
  const noteText = manualStop ? 'Detenido manualmente: no arrancará al reiniciar el servidor hasta que lo inicies.' : '';
  if (r.note) {
    setText(r.note, noteText);
    r.note.hidden = !manualStop;
  }

  const allowed = new Set(ACTIONS[status] || ACTIONS.error);
  for (const btn of r.actions.querySelectorAll('[data-action]')) {
    btn.hidden = !allowed.has(btn.dataset.action);
    btn.disabled = busy;
  }
  el.classList.toggle('is-busy', busy);
  if (busy) el.setAttribute('aria-busy', 'true');
  else el.removeAttribute('aria-busy');
}

/** Refresh only the uptime cell (called by a slow ticker). */
export function tickUptime(card) {
  const t = card.tunnel;
  if (t && t.status === 'running') setText(card.r.uptime, uptime(t.startedAt));
}
