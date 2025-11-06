const CloudflaredManager = require('../utils/cloudflared');
const ConfigManager = require('../utils/config');
const SystemdManager = require('../utils/systemd');
const DockerManager = require('../utils/docker');
const TunnelStateManager = require('../utils/tunnelStateManager');
const logger = require('../utils/logger');
const { auditTunnel, auditSystem } = require('../utils/auditLogger');

class TunnelController {
  constructor() {
    this.cloudflared = new CloudflaredManager();
    this.config = new ConfigManager();
    this.systemd = new SystemdManager();
    this.docker = new DockerManager();
    this.stateManager = new TunnelStateManager();
    this.containerMode = process.env.CONTAINER_MODE === 'true';
  }

  // Get dashboard data
  async getDashboard(req, res) {
    try {
      // Ensure cloudflared is installed
      await this.cloudflared.ensureInstalled();
      
      let tunnels = [];
      let cloudflaredInstalled = true;
      let needsAuth = false;
      let error = null;
      
      try {
        // Try to get tunnels and their status
        tunnels = await this.cloudflared.listTunnels();
      } catch (tunnelError) {
        logger.warn('Could not list tunnels:', tunnelError.message);

        // Check if it's an authentication error
        if (tunnelError.message.includes('origin cert') ||
            tunnelError.message.includes('origincert') ||
            tunnelError.message.includes('cert.pem')) {
          needsAuth = true;
          error = 'Cloudflared needs to be authenticated with your Cloudflare account.';
        } else {
          error = tunnelError.message;
        }
      }
      
      const services = await this.systemd.getAllTunnelServices();
    
    // Get auto-start state for all tunnels
    const tunnelState = await this.stateManager.loadState();
    
    // Merge tunnel data with service status and auto-start state
    const tunnelData = tunnels.map(tunnel => {
      const service = services.find(s => s.name === tunnel.name);
      const isAutoStartEnabled = tunnelState[tunnel.name] && tunnelState[tunnel.name].enabled;
      
      return {
        ...tunnel,
        status: service ? service.status : 'inactive',
        active: service ? service.active : false,
        running: service ? service.running : false,
        hasConfig: false, // Will be checked individually if needed
        autoStart: isAutoStartEnabled || false
      };
    });

      res.render('dashboard', {
        title: 'Cloudflare Tunnel Admin',
        tunnels: tunnelData,
        cloudflaredInstalled: cloudflaredInstalled,
        needsAuth: needsAuth,
        error: error
      });
    } catch (error) {
      logger.error('Dashboard error:', error);
      res.render('dashboard', {
        title: 'Cloudflare Tunnel Admin',
        tunnels: [],
        cloudflaredInstalled: false,
        needsAuth: false,
        error: error.message
      });
    }
  }

  // Create new tunnel
  async createTunnel(req, res) {
    try {
      const { name, hostname, port, fallback, autoStart } = req.body;
      
      // Validate input
      if (!name || !hostname || !port) {
        return res.status(400).json({ 
          success: false, 
          error: 'Name, hostname, and port are required' 
        });
      }

      // Validate port number
      const portNum = parseInt(port);
      if (isNaN(portNum) || portNum < 1 || portNum > 65535) {
        return res.status(400).json({ 
          success: false, 
          error: 'Port must be a valid number between 1 and 65535' 
        });
      }

      // Validate hostname
      const hostnameRegex = /^[a-zA-Z0-9]([a-zA-Z0-9\-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9\-]{0,61}[a-zA-Z0-9])?)*$/;
      if (!hostnameRegex.test(hostname)) {
        return res.status(400).json({ 
          success: false, 
          error: 'Invalid hostname format' 
        });
      }

      // Ensure cloudflared is installed
      await this.cloudflared.ensureInstalled();

      // Create the tunnel and capture UUID
      logger.info(`Creating tunnel: ${name}`);
      const tunnelResult = await this.cloudflared.createTunnel(name);

      if (!tunnelResult.success || !tunnelResult.uuid) {
        throw new Error('Failed to create tunnel or extract UUID');
      }

      const tunnelUuid = tunnelResult.uuid;
      logger.info(`Tunnel created with UUID: ${tunnelUuid}`);

      // Create DNS route for the tunnel
      logger.info(`Creating DNS route: ${hostname} -> ${name}`);
      await this.cloudflared.createDNSRoute(name, hostname);

      // Generate and write config with UUID
      logger.info(`Generating config for tunnel: ${name} (UUID: ${tunnelUuid})`);
      const configContent = this.config.generateConfig(name, hostname, portNum, tunnelUuid, fallback);
      await this.config.writeConfig(name, configContent);

      // Create systemd service
      logger.info(`Creating systemd service for tunnel: ${name}`);
      await this.config.writeSystemdService(name);

      // Enable and start service if requested
      logger.info(`Auto-start requested: ${autoStart}`);
      if (autoStart) {
        logger.info(`Enabling service for tunnel: ${name}`);
        await this.systemd.enableService(name);

        // Mark tunnel as enabled in state manager for auto-restart
        await this.stateManager.enableTunnel(name, {
          hostname: hostname,
          port: portNum,
          uuid: tunnelUuid,
          fallback: fallback
        });

        logger.info(`Starting service for tunnel: ${name}`);
        const startResult = await this.systemd.startService(name);
        logger.debug('Start service result:', startResult);
      } else {
        logger.info('Auto-start not requested, tunnel created but not started');
        // Still save the tunnel config in state but mark as disabled
        await this.stateManager.disableTunnel(name);
      }

      // Audit: Log tunnel creation
      auditTunnel.create(name, {
        hostname,
        port: portNum,
        autoStart: autoStart || false
      }, req);

      res.json({
        success: true,
        message: `Tunnel "${name}" created successfully`,
        tunnel: { name, hostname, port: portNum }
      });

    } catch (error) {
      logger.error('Create tunnel error:', error);
      res.status(500).json({
        success: false,
        error: error.message
      });
    }
  }

  // Internal method to start a tunnel - can be called directly without HTTP req/res
  async startTunnelInternal(name) {
    try {
      if (!name) {
        throw new Error('Tunnel name is required');
      }

      return await this.systemd.startService(name);
    } catch (error) {
      logger.error('Start tunnel error:', error);
      return {
        success: false,
        error: error.message
      };
    }
  }

  // Start tunnel service - HTTP endpoint
  async startTunnel(req, res) {
    try {
      const { name } = req.params;

      if (!name) {
        return res.status(400).json({
          success: false,
          error: 'Tunnel name is required'
        });
      }

      logger.info(`Starting tunnel: ${name}`);
      const result = await this.startTunnelInternal(name);

      // Audit: Log tunnel start
      if (result.success) {
        auditTunnel.start(name, req);
      }

      res.json(result);

    } catch (error) {
      logger.error('Start tunnel error:', error);
      res.status(500).json({
        success: false,
        error: error.message
      });
    }
  }

  // Stop tunnel service
  async stopTunnel(req, res) {
    try {
      const { name } = req.params;

      if (!name) {
        return res.status(400).json({
          success: false,
          error: 'Tunnel name is required'
        });
      }

      logger.info(`Stopping tunnel: ${name}`);
      const result = await this.systemd.stopService(name);

      // Audit: Log tunnel stop
      if (result.success) {
        auditTunnel.stop(name, req);
      }

      res.json(result);

    } catch (error) {
      logger.error('Stop tunnel error:', error);
      res.status(500).json({
        success: false,
        error: error.message
      });
    }
  }

  // Delete tunnel
  async deleteTunnel(req, res) {
    try {
      const { name } = req.params;
      
      if (!name) {
        return res.status(400).json({ 
          success: false, 
          error: 'Tunnel name is required' 
        });
      }

      // Get hostname from config before deleting files (for DNS cleanup)
      const hostname = await this.cloudflared.getHostnameFromConfig(name);
      logger.info(`Found hostname for tunnel ${name}: ${hostname}`);

      // Stop and disable service first
      try {
        await this.systemd.stopService(name);
        await this.systemd.disableService(name);
      } catch (error) {
        logger.warn('Could not stop/disable service:', error.message);
      }

      // Delete DNS route if hostname was found
      if (hostname) {
        try {
          logger.info(`Attempting to delete DNS route: ${hostname}`);
          await this.cloudflared.deleteDNSRoute(name, hostname);
        } catch (error) {
          logger.warn('Could not delete DNS route:', error.message);
          // Continue with tunnel deletion even if DNS cleanup fails
        }
      } else {
        logger.warn('Could not find hostname for DNS cleanup');
      }

      // Remove config and service files
      await this.config.removeFiles(name);

      // Delete the tunnel
      await this.cloudflared.deleteTunnel(name);

      // Audit: Log tunnel deletion
      auditTunnel.delete(name, req);

      res.json({
        success: true,
        message: `Tunnel "${name}" deleted successfully${hostname ? ' (DNS route also removed)' : ''}`
      });

    } catch (error) {
      logger.error('Delete tunnel error:', error);
      res.status(500).json({
        success: false,
        error: error.message
      });
    }
  }

  // Get tunnel logs
  async getTunnelLogs(req, res) {
    try {
      const { name } = req.params;
      const lines = parseInt(req.query.lines) || 50;

      if (!name) {
        return res.status(400).json({
          success: false,
          error: 'Tunnel name is required'
        });
      }

      const logs = await this.systemd.getServiceLogs(name, lines);
      res.json({
        success: true,
        logs: logs
      });

    } catch (error) {
      logger.error('Get logs error:', error);
      res.status(500).json({
        success: false,
        error: error.message
      });
    }
  }

  // Stream tunnel logs via WebSocket
  streamTunnelLogs(socket, tunnelName) {
    try {
      const logStream = this.systemd.streamServiceLogs(tunnelName, (error, data) => {
        if (error) {
          socket.emit('log-error', { error: error.message });
        } else if (data) {
          socket.emit('log-data', { data: data });
        }
      });

      // Handle client disconnect
      socket.on('disconnect', () => {
        if (logStream && logStream.kill) {
          logStream.kill();
        }
      });

      // Handle stop log stream
      socket.on('stop-logs', () => {
        if (logStream && logStream.kill) {
          logStream.kill();
        }
      });

      return logStream;

    } catch (error) {
      socket.emit('log-error', { error: error.message });
    }
  }

  // Get tunnel status
  async getTunnelStatus(req, res) {
    try {
      const { name } = req.params;

      if (!name) {
        return res.status(400).json({
          success: false,
          error: 'Tunnel name is required'
        });
      }

      const status = await this.systemd.getServiceStatus(name);
      res.json({
        success: true,
        status: status
      });

    } catch (error) {
      logger.error('Get status error:', error);
      res.status(500).json({
        success: false,
        error: error.message
      });
    }
  }

  // Install cloudflared
  async installCloudflared(req, res) {
    try {
      logger.info('Installing cloudflared...');

      // Audit: Log cloudflared installation
      auditSystem.cloudflaredInstall(req);

      await this.cloudflared.install();
      res.json({
        success: true,
        message: 'Cloudflared installed successfully'
      });

    } catch (error) {
      logger.error('Install cloudflared error:', error);
      res.status(500).json({
        success: false,
        error: error.message
      });
    }
  }

  // Execute terminal command (simplified terminal)
  async executeTerminalCommand(req, res) {
    try {
      const { command } = req.body;
      
      if (!command) {
        return res.status(400).json({ 
          success: false, 
          error: 'Command is required' 
        });
      }

      // Security: Only allow specific safe commands
      const allowedCommands = [
        'cloudflared tunnel login',
        'cloudflared tunnel list',
        'cloudflared version',
        'cloudflared --version',
        'ls -la /etc/cloudflared/',
        'ls -la /home/appuser/.cloudflared/',
        'whoami',
        'pwd',
        'date',
        'uname -a'
      ];

      // Check if command starts with any allowed command
      const isAllowed = allowedCommands.some(allowed =>
        command.trim().toLowerCase().startsWith(allowed.toLowerCase())
      );

      // Audit: Log terminal command attempt
      auditSystem.terminalCommand(command, isAllowed, req);

      if (!isAllowed) {
        return res.json({
          success: false,
          error: `Command not allowed. Allowed commands: ${allowedCommands.join(', ')}`
        });
      }

      // Execute the command
      const output = await this.executeCommand(command);
      
      res.json({
        success: true,
        output: output,
        command: command
      });

    } catch (error) {
      logger.error('Execute terminal command error:', error);
      res.json({
        success: false,
        error: error.message,
        output: `Error executing command: ${error.message}`
      });
    }
  }

  // Toggle auto-start for existing tunnel
  async toggleAutoStart(req, res) {
    try {
      const { name } = req.params;
      const { enabled } = req.body;

      if (!name) {
        return res.status(400).json({
          success: false,
          error: 'Tunnel name is required'
        });
      }

      if (typeof enabled !== 'boolean') {
        return res.status(400).json({
          success: false,
          error: 'enabled must be a boolean value'
        });
      }

      logger.info(`Toggling auto-start for tunnel: ${name} to ${enabled}`);

      if (enabled) {
        // Get tunnel info to save in state
        const tunnels = await this.cloudflared.listTunnels();
        const tunnel = tunnels.find(t => t.name === name);

        if (!tunnel) {
          return res.status(404).json({
            success: false,
            error: 'Tunnel not found'
          });
        }

        // Enable tunnel in state manager
        await this.stateManager.enableTunnel(name, {
          hostname: tunnel.hostname || 'unknown',
          port: tunnel.port || 80,
          uuid: tunnel.uuid || tunnel.id,
          fallback: tunnel.fallback || null
        });

        logger.info(`Auto-start enabled for tunnel: ${name}`);
      } else {
        // Disable tunnel in state manager
        await this.stateManager.disableTunnel(name);
        logger.info(`Auto-start disabled for tunnel: ${name}`);
      }

      // Audit: Log auto-start toggle
      auditTunnel.autoStartChange(name, enabled, req);

      res.json({
        success: true,
        message: `Auto-start ${enabled ? 'enabled' : 'disabled'} for tunnel "${name}"`,
        autoStart: enabled
      });

    } catch (error) {
      logger.error('Toggle auto-start error:', error);
      res.status(500).json({
        success: false,
        error: error.message
      });
    }
  }

  // Helper method to execute commands safely
  async executeCommand(command) {
    return new Promise((resolve, reject) => {
      const { exec } = require('child_process');
      
      // Set timeout for command execution
      const timeout = 30000; // 30 seconds
      
      exec(command, { 
        timeout: timeout,
        cwd: '/app',
        env: {
          ...process.env,
          HOME: '/home/appuser',
          USER: 'appuser'
        }
      }, (error, stdout, stderr) => {
        if (error) {
          // Handle timeout specifically
          if (error.code === 'ETIMEDOUT') {
            reject(new Error('Command timed out after 30 seconds'));
          } else {
            reject(new Error(`Command failed: ${error.message}`));
          }
          return;
        }
        
        // Combine stdout and stderr for complete output
        let output = '';
        if (stdout) output += stdout;
        if (stderr) output += stderr;
        
        // If no output, provide a default message
        if (!output.trim()) {
          output = 'Command executed successfully (no output)';
        }
        
        resolve(output);
      });
    });
  }

}

module.exports = TunnelController;
