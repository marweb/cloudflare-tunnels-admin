const TunnelAutoStart = require('../utils/tunnelAutoStart');
const CloudflaredManager = require('../utils/cloudflared');
const logger = require('../utils/logger');

async function main() {
  const autoStart = new TunnelAutoStart();
  const cloudflared = new CloudflaredManager();

  try {
    logger.info('Initializing tunnel auto-start service process');
    await cloudflared.ensureInstalled();
    await autoStart.initialize();

    const result = await autoStart.startAllEnabledTunnels();
    logger.info('Auto-start run completed', result);

    autoStart.startHealthMonitoring(30000);

    process.on('SIGTERM', () => {
      logger.info('Stopping tunnel health monitoring (SIGTERM)');
      autoStart.stopHealthMonitoring();
      process.exit(0);
    });

    process.on('SIGINT', () => {
      logger.info('Stopping tunnel health monitoring (SIGINT)');
      autoStart.stopHealthMonitoring();
      process.exit(0);
    });
  } catch (error) {
    logger.error('Auto-start service failed', { error: error.message, stack: error.stack });
    process.exit(1);
  }
}

main();
