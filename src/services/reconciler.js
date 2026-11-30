'use strict';

/**
 * Startup reconciler (idempotent).
 *
 * 1. List YAMLs in CONFIG_DIR (tunnelConfig.listNames, which already excludes
 *    SYSTEM_CONFIG and tunnel-state.json) and managed containers.
 * 2. Existing managed containers are ADOPTED as-is (never recreated, never
 *    restarted, restart policy untouched).
 * 3. YAML with tunnel-state.json `enabled: true` and no container ->
 *    createTunnelContainer(name, {autoStart:true}) + start.
 * 4. Never deletes or stops anything. Logs every action.
 * Errors on one tunnel never abort the others; Docker unavailable -> warn and return.
 *
 * @typedef {object} ReconcileReport
 * @property {string[]} adopted
 * @property {string[]} created
 * @property {string[]} skipped
 * @property {Array<{name: string, error: string}>} errors
 *
 * @typedef {object} Reconciler
 * @property {() => Promise<ReconcileReport>} run
 */

/**
 * @param {object} deps
 * @param {import('../config').Config} deps.config
 * @param {ReturnType<import('../lib/logger').createLogger>} deps.logger
 * @param {import('./dockerRuntime').DockerRuntime} deps.docker
 * @param {import('./tunnelConfig').TunnelConfigStore} deps.tunnelConfig
 * @returns {Reconciler}
 */
function createReconciler(deps) {
  const { logger, docker, tunnelConfig } = deps;
  let running = null;

  async function reconcile() {
    /** @type {ReconcileReport} */
    const report = { adopted: [], created: [], skipped: [], errors: [] };

    if (!(await docker.ping())) {
      logger.warn('Docker no está disponible: se omite la reconciliación');
      report.errors.push({ name: '*', error: 'Docker no está disponible' });
      return report;
    }

    let names;
    let containers;
    try {
      [names, containers] = await Promise.all([tunnelConfig.listNames(), docker.listManaged()]);
    } catch (err) {
      logger.error('No se pudo leer el estado inicial', { error: err.message });
      report.errors.push({ name: '*', error: err.message });
      return report;
    }

    const byName = new Map(containers.filter((c) => c.name).map((c) => [c.name, c]));
    const lowerContainers = new Set(containers.map((c) => c.name.toLowerCase()));
    for (const c of containers) {
      if (!c.name) continue;
      report.adopted.push(c.name);
      logger.info('Contenedor adoptado', { name: c.name, status: c.status, autoStart: c.autoStart });
    }

    const state = await tunnelConfig.readState();
    for (const name of names) {
      if (byName.has(name)) continue;
      if (lowerContainers.has(name.toLowerCase())) {
        report.skipped.push(name);
        logger.warn('Otro túnel usa ya el contenedor de este nombre', { name });
        continue;
      }
      const entry = state && Object.hasOwn(state, name) ? state[name] : null;
      if (!entry || entry.enabled !== true) {
        report.skipped.push(name);
        logger.info('Túnel sin contenedor y sin auto-arranque previo: se deja sin desplegar', { name });
        continue;
      }
      try {
        await tunnelConfig.read(name); // never deploy a broken YAML
        await docker.createTunnelContainer(name, { autoStart: true });
        await docker.start(name);
        report.created.push(name);
        logger.info('Contenedor creado y arrancado (migración desde v1)', { name });
      } catch (err) {
        report.errors.push({ name, error: err.message });
        logger.error('No se pudo crear el contenedor del túnel', { name, error: err.message });
      }
    }
    return report;
  }

  return {
    run: () => {
      // Concurrent calls share the same run (idempotent and race-free).
      if (!running) running = reconcile().finally(() => (running = null));
      return running;
    },
  };
}

module.exports = { createReconciler };
