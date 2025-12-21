const fs = require('fs-extra');
const path = require('path');
const os = require('os');
const { exec } = require('child_process');
const logger = require('./logger');

const SERVICE_NAME = 'cloudflare-tunnel-autostart';
const SERVICE_FILE = `/etc/systemd/system/${SERVICE_NAME}.service`;
const isContainer = process.env.CONTAINER_MODE === 'true';

function execPromise(command) {
  return new Promise((resolve, reject) => {
    exec(command, (error, stdout, stderr) => {
      if (error) {
        return reject(new Error(stderr || error.message));
      }
      resolve({ stdout, stderr });
    });
  });
}

async function detectOsInfo() {
  const platform = os.platform();
  let distro = null;
  let version = null;

  if (platform === 'linux') {
    try {
      const osRelease = await fs.readFile('/etc/os-release', 'utf8');
      osRelease.split('\n').forEach((line) => {
        if (line.startsWith('NAME=')) {
          distro = line.split('=')[1].replace(/"/g, '');
        }
        if (line.startsWith('VERSION=')) {
          version = line.split('=')[1].replace(/"/g, '');
        }
      });
    } catch (error) {
      logger.warn('Could not read /etc/os-release for distro info', { error: error.message });
    }
  }

  return { platform, distro, version };
}

async function hasSystemctl() {
  try {
    await execPromise('command -v systemctl');
    return true;
  } catch (error) {
    return false;
  }
}

class StartupService {
  constructor() {
    this.serviceName = SERVICE_NAME;
    this.serviceFile = SERVICE_FILE;
    this.scriptPath = path.join(__dirname, '..', 'scripts', 'tunnel-autostart.js');
  }

  async ensureService() {
    if (isContainer) {
      logger.info('Startup service skipped: running inside container mode');
      return { supported: false, reason: 'container' };
    }

    const { platform, distro, version } = await detectOsInfo();
    logger.info('Detected host OS', { platform, distro, version });

    if (platform !== 'linux') {
      logger.warn('Startup service only supported on Linux with systemd');
      return { supported: false, reason: 'platform' };
    }

    const systemctlAvailable = await hasSystemctl();
    if (!systemctlAvailable) {
      logger.warn('systemctl not found; cannot install startup service');
      return { supported: false, reason: 'systemctl' };
    }

    await this.writeServiceFile();
    await execPromise('systemctl daemon-reload');
    await execPromise(`systemctl enable ${this.serviceName}`);
    await execPromise(`systemctl restart ${this.serviceName}`);

    logger.info('Startup service enabled and running', { service: this.serviceName });
    return { supported: true };
  }

  async writeServiceFile() {
    const nodePath = process.execPath || '/usr/bin/node';
    const workingDir = path.join(__dirname, '..');

    const serviceContent = `# Auto-start Cloudflare tunnels marked as enabled\n` +
`[Unit]\n` +
`Description=Cloudflare Tunnel Auto-Start Manager\n` +
`After=network-online.target\n` +
`Wants=network-online.target\n\n` +
`[Service]\n` +
`Type=simple\n` +
`WorkingDirectory=${workingDir}\n` +
`ExecStart=${nodePath} ${this.scriptPath}\n` +
`Restart=always\n` +
`RestartSec=5s\n` +
`User=root\n\n` +
`[Install]\n` +
`WantedBy=multi-user.target\n`;

    await fs.writeFile(this.serviceFile, serviceContent, { mode: 0o644 });
  }
}

module.exports = new StartupService();
