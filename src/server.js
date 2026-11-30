'use strict';

/**
 * Entry point: load config, wire services, create app + socket, run the
 * reconciler (non-blocking), listen, and shut down gracefully.
 */

const http = require('node:http');
const { loadConfig, ConfigError } = require('./config');
const { createLogger } = require('./lib/logger');
const { createApp } = require('./app');
const { attachSocket } = require('./realtime/socket');
const { createCloudflaredCli } = require('./services/cloudflaredCli');
const { createDockerRuntime } = require('./services/dockerRuntime');
const { createTunnelConfig } = require('./services/tunnelConfig');
const { createTunnelService } = require('./services/tunnelService');
const { createReconciler } = require('./services/reconciler');

const SHUTDOWN_TIMEOUT_MS = 10_000;

/**
 * Startup warning when the credentials directory has no cert.pem: usually the
 * panel was deployed in a different Dokploy project and got an empty volume.
 */
function checkCredentials(config, logger, cli, docker) {
  Promise.resolve()
    .then(() => cli.isAuthenticated())
    .then(async (ok) => {
      if (ok) return;
      let volume = config.credentialsVolume || null;
      if (!volume) volume = await docker.resolveCredentialsVolume().catch(() => null);
      logger.warn(
        `No hay cert.pem en ${config.credentialsDir}${volume ? ` (volumen ${volume})` : ''}. ` +
          'Si es una migración, despliega en el mismo proyecto de Dokploy que la versión anterior para reutilizar el volumen de credenciales, o ejecuta "cloudflared tunnel login".',
      );
    })
    .catch((err) => logger.warn('No se pudo comprobar cert.pem', { error: err.message }));
}

function main() {
  let config;
  try {
    config = loadConfig(process.env);
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`${err.message}\nEl panel no puede arrancar hasta corregir la configuración.\n`);
      process.exit(1);
    }
    throw err;
  }

  const logger = createLogger({ level: config.logLevel });
  for (const w of config.warnings) logger.warn(w);

  const cli = createCloudflaredCli({ config, logger: logger.child('cloudflared') });
  const docker = createDockerRuntime({ config, logger: logger.child('docker') });
  const tunnelConfig = createTunnelConfig({ config, logger: logger.child('config') });
  const tunnelService = createTunnelService({ config, logger: logger.child('tunnels'), cli, docker, tunnelConfig });
  const reconciler = createReconciler({ config, logger: logger.child('reconciler'), docker, tunnelConfig });

  const app = createApp({ config, logger, tunnelService });
  const server = http.createServer(app);
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.requestTimeout = 120_000;

  const io = attachSocket(server, app.get('sessionMiddleware'), {
    logger,
    tunnelService,
    dockerRuntime: docker,
    sessionStore: app.get('sessionStore'),
    allowedOrigins: config.allowedOrigins,
  });
  // Logout closes that session's open sockets (logs and live updates).
  app.set('onLogout', (sid) => io.disconnectSession(sid));

  server.on('error', (err) => {
    logger.error('No se pudo iniciar el servidor HTTP', { error: err.message, code: err.code });
    process.exit(1);
  });

  server.listen(config.port, config.host, () => {
    logger.info(`Panel v${config.panelVersion} escuchando en http://${config.host}:${config.port}`);
    checkCredentials(config, logger, cli, docker);
    reconciler
      .run()
      .then((report) => logger.info('Reconciliación completada', report))
      .catch((err) => logger.error('La reconciliación falló', { error: err.message }));
  });

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`Recibido ${signal}, cerrando...`);
    const force = setTimeout(() => process.exit(0), SHUTDOWN_TIMEOUT_MS);
    force.unref();
    // io.close() also closes the underlying HTTP server.
    io.close(() => {
      const store = app.get('sessionStore');
      if (store && typeof store.stopInterval === 'function') store.stopInterval();
      process.exit(0);
    });
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (reason) => {
    logger.error('Promesa rechazada sin manejar', { error: reason instanceof Error ? reason.message : String(reason) });
  });
}

if (require.main === module) {
  main();
}

module.exports = { main };
