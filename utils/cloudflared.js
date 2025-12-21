const { spawn, exec } = require('child_process');
const fs = require('fs-extra');
const path = require('path');
const axios = require('axios');
const tar = require('tar');
const os = require('os');
const { getAuthArgs, loadAuthSettings, AUTH_METHODS } = require('./authStrategy');

class CloudflaredManager {
  constructor() {
    this.cloudflaredPath = '/usr/local/bin/cloudflared';
    this.configDir = '/etc/cloudflared';
    this.systemdDir = '/etc/systemd/system';
  }

  // Check if cloudflared is installed
  async isInstalled() {
    return new Promise((resolve) => {
      exec('which cloudflared', (error, stdout) => {
        if (error) {
          resolve(false);
        } else {
          this.cloudflaredPath = stdout.trim();
          resolve(true);
        }
      });
    });
  }

  // Install cloudflared using official method (fallback)
  async installOfficial() {
    try {
      console.log('Installing cloudflared using official method...');
      
      return new Promise((resolve, reject) => {
        // Use the official installation script
        const installCmd = `
          curl -L --output cloudflared.deb https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64.deb && \
          sudo dpkg -i cloudflared.deb && \
          rm cloudflared.deb
        `;
        
        exec(installCmd, (error, stdout, stderr) => {
          if (error) {
            console.error('Official installation failed:', error);
            reject(error);
          } else {
            console.log('Cloudflared installed successfully via official method');
            this.cloudflaredPath = '/usr/local/bin/cloudflared';
            resolve(true);
          }
        });
      });
    } catch (error) {
      console.error('Failed to install cloudflared via official method:', error);
      throw error;
    }
  }

  // Install cloudflared from GitHub releases
  async install() {
    try {
      console.log('Installing cloudflared...');
      
      // Try official method first
      try {
        await this.installOfficial();
        return true;
      } catch (officialError) {
        console.log('Official installation failed, trying GitHub releases...');
      }
      
      // Get the latest release info
      const response = await axios.get('https://api.github.com/repos/cloudflare/cloudflared/releases/latest');
      const release = response.data;
      
      // Find the Linux AMD64 asset - try multiple patterns
      let asset = release.assets.find(asset => 
        asset.name.includes('linux-amd64') && (asset.name.endsWith('.tgz') || asset.name.endsWith('.tar.gz'))
      );
      
      // Try alternative naming patterns
      if (!asset) {
        asset = release.assets.find(asset => 
          asset.name.includes('linux_amd64') && (asset.name.endsWith('.tgz') || asset.name.endsWith('.tar.gz'))
        );
      }
      
      // Try without compression extension
      if (!asset) {
        asset = release.assets.find(asset => 
          asset.name.includes('linux-amd64') && !asset.name.includes('.sig')
        );
      }
      
      // Try direct binary download
      if (!asset) {
        asset = release.assets.find(asset => 
          asset.name === 'cloudflared-linux-amd64'
        );
      }
      
      if (!asset) {
        console.log('Available assets:', release.assets.map(a => a.name));
        throw new Error('Could not find Linux AMD64 release. Available assets: ' + release.assets.map(a => a.name).join(', '));
      }

      // Download the binary
      const downloadUrl = asset.browser_download_url;
      const tempDir = os.tmpdir();
      const downloadPath = path.join(tempDir, 'cloudflared.tgz');
      
      console.log(`Downloading from: ${downloadUrl}`);
      const downloadResponse = await axios({
        method: 'GET',
        url: downloadUrl,
        responseType: 'stream'
      });

      const writer = fs.createWriteStream(downloadPath);
      downloadResponse.data.pipe(writer);

      await new Promise((resolve, reject) => {
        writer.on('finish', resolve);
        writer.on('error', reject);
      });

      let binaryPath;
      
      // Check if the downloaded file is compressed
      if (asset.name.endsWith('.tgz') || asset.name.endsWith('.tar.gz')) {
        // Extract the binary from compressed file
        const extractDir = path.join(tempDir, 'cloudflared-extract');
        await fs.ensureDir(extractDir);
        
        await tar.x({
          file: downloadPath,
          cwd: extractDir
        });

        // Find the cloudflared binary in extracted files
        const files = await fs.readdir(extractDir);
        const binaryFile = files.find(file => file === 'cloudflared' || file.endsWith('/cloudflared'));
        
        if (!binaryFile) {
          throw new Error('Could not find cloudflared binary in extracted files');
        }

        binaryPath = path.join(extractDir, binaryFile);
      } else {
        // Direct binary download - just rename the file
        binaryPath = path.join(tempDir, 'cloudflared');
        await fs.move(downloadPath, binaryPath);
        await fs.chmod(binaryPath, '755');
      }
      
      // Move to /usr/local/bin and make executable
      return new Promise((resolve, reject) => {
        exec(`sudo cp "${binaryPath}" /usr/local/bin/cloudflared && sudo chmod +x /usr/local/bin/cloudflared`, (error) => {
          if (error) {
            reject(error);
          } else {
            console.log('Cloudflared installed successfully');
            this.cloudflaredPath = '/usr/local/bin/cloudflared';
            resolve(true);
          }
        });
      });

    } catch (error) {
      console.error('Failed to install cloudflared:', error);
      throw error;
    }
  }

  // Ensure cloudflared is available
  async ensureInstalled() {
    const installed = await this.isInstalled();
    if (!installed) {
      await this.install();
    }
    return true;
  }

  // Execute cloudflared command
  executeCommand(args, options = {}) {
    const finalArgs = Array.isArray(args) ? [...args] : [];
    if (this.shouldApplyAuth(finalArgs)) {
      finalArgs.push(...getAuthArgs());
    }

    return spawn(this.cloudflaredPath, finalArgs, {
      stdio: options.stdio || 'pipe',
      ...options
    });
  }

  shouldApplyAuth(args) {
    return Array.isArray(args) && args.includes('tunnel');
  }

  // Trigger browser-based login when using that method
  async authenticate() {
    const { method } = loadAuthSettings();
    if (method === AUTH_METHODS.BROWSER) {
      return new Promise((resolve, reject) => {
        const process = this.executeCommand(['tunnel', 'login'], { stdio: 'inherit' });
        process.on('close', (code) => {
          if (code === 0) {
            resolve(true);
          } else {
            reject(new Error('cloudflared login failed'));
          }
        });
      });
    }
    return true;
  }

  // Get list of tunnels
  async listTunnels() {
    return new Promise((resolve, reject) => {
      const process = this.executeCommand(['tunnel', 'list']);
      let output = '';
      let error = '';

      process.stdout.on('data', (data) => {
        output += data.toString();
      });

      process.stderr.on('data', (data) => {
        error += data.toString();
      });

      process.on('close', (code) => {
        if (code === 0) {
          const tunnels = this.parseTunnelList(output);
          resolve(tunnels);
        } else {
          reject(new Error(error || 'Failed to list tunnels'));
        }
      });
    });
  }

  // Parse tunnel list output
  parseTunnelList(output) {
    const lines = output.split('\n').filter(line => line.trim());
    const tunnels = [];
    
    // Skip header lines and parse tunnel data
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line.includes('ID') && line.includes('NAME')) continue; // Skip header
      if (line.includes('---')) continue; // Skip separator
      if (!line) continue;
      
      const parts = line.split(/\s+/);
      if (parts.length >= 3) {
        tunnels.push({
          id: parts[0],
          name: parts[1],
          created: parts.slice(2).join(' ')
        });
      }
    }
    
    return tunnels;
  }

  // Create a new tunnel
  async createTunnel(name) {
    return new Promise((resolve, reject) => {
      // Validate tunnel name
      if (!/^[a-zA-Z0-9-_]+$/.test(name)) {
        reject(new Error('Invalid tunnel name. Use only letters, numbers, hyphens, and underscores.'));
        return;
      }

      console.log(`🚇 Creating tunnel: ${name}`);
      const process = this.executeCommand(['tunnel', 'create', name]);
      let output = '';
      let error = '';

      process.stdout.on('data', (data) => {
        output += data.toString();
      });

      process.stderr.on('data', (data) => {
        error += data.toString();
      });

      process.on('close', (code) => {
        if (code === 0) {
          console.log(`🚇 Tunnel creation output:`, output);
          
          // Extract tunnel UUID from output
          // Output format: "Created tunnel <name> with id <UUID>"
          const uuidMatch = output.match(/with id ([a-f0-9-]{36})/i);
          const tunnelUuid = uuidMatch ? uuidMatch[1] : null;
          
          if (!tunnelUuid) {
            console.error(`🚇 Could not extract tunnel UUID from output:`, output);
            reject(new Error('Failed to extract tunnel UUID from cloudflared output'));
            return;
          }
          
          console.log(`🚇 Tunnel created successfully - Name: ${name}, UUID: ${tunnelUuid}`);
          resolve({ 
            success: true, 
            output,
            name: name,
            uuid: tunnelUuid,
            credentialsFile: `/home/appuser/.cloudflared/${tunnelUuid}.json`
          });
        } else {
          console.error(`🚇 Failed to create tunnel:`, error);
          reject(new Error(error || 'Failed to create tunnel'));
        }
      });
    });
  }

  // Create DNS route for tunnel
  async createDNSRoute(tunnelName, hostname) {
    return new Promise((resolve, reject) => {
      console.log(`🌐 Creating DNS route for tunnel ${tunnelName} -> ${hostname}`);
      
      const process = this.executeCommand(['tunnel', 'route', 'dns', tunnelName, hostname]);
      let output = '';
      let error = '';

      process.stdout.on('data', (data) => {
        output += data.toString();
      });

      process.stderr.on('data', (data) => {
        error += data.toString();
      });

      process.on('close', (code) => {
        if (code === 0) {
          console.log(`🌐 DNS route created successfully: ${hostname} -> ${tunnelName}`);
          resolve({ success: true, output });
        } else {
          console.error(`🌐 Failed to create DNS route: ${error}`);
          reject(new Error(error || 'Failed to create DNS route'));
        }
      });
    });
  }

  // Delete DNS route for tunnel
  async deleteDNSRoute(tunnelName, hostname) {
    return new Promise((resolve, reject) => {
      console.log(`🗑️ Deleting DNS route for tunnel ${tunnelName} -> ${hostname}`);
      
      const process = this.executeCommand(['tunnel', 'route', 'dns', '--overwrite-dns', tunnelName, hostname]);
      let output = '';
      let error = '';

      process.stdout.on('data', (data) => {
        output += data.toString();
      });

      process.stderr.on('data', (data) => {
        error += data.toString();
      });

      process.on('close', (code) => {
        if (code === 0) {
          console.log(`🗑️ DNS route deleted successfully: ${hostname}`);
          resolve({ success: true, output });
        } else {
          console.warn(`🗑️ Warning: Could not delete DNS route: ${error}`);
          // Don't reject here, as DNS cleanup is not critical for tunnel deletion
          resolve({ success: false, error: error || 'Failed to delete DNS route' });
        }
      });
    });
  }

  // Get hostname from tunnel config file
  async getHostnameFromConfig(tunnelName) {
    try {
      const configPath = `/etc/cloudflared/${tunnelName}.yml`;
      const fs = require('fs-extra');
      
      if (!(await fs.pathExists(configPath))) {
        return null;
      }
      
      const configContent = await fs.readFile(configPath, 'utf8');
      const lines = configContent.split('\n');
      
      for (const line of lines) {
        if (line.trim().startsWith('- hostname:')) {
          const hostname = line.split('hostname:')[1]?.trim();
          return hostname;
        }
      }
      
      return null;
    } catch (error) {
      console.error('Error reading hostname from config:', error);
      return null;
    }
  }

  // Delete a tunnel
  async deleteTunnel(name) {
    return new Promise((resolve, reject) => {
      const process = this.executeCommand(['tunnel', 'delete', name]);
      let output = '';
      let error = '';

      process.stdout.on('data', (data) => {
        output += data.toString();
      });

      process.stderr.on('data', (data) => {
        error += data.toString();
      });

      process.on('close', (code) => {
        if (code === 0) {
          resolve({ success: true, output });
        } else {
          reject(new Error(error || 'Failed to delete tunnel'));
        }
      });
    });
  }
}

module.exports = CloudflaredManager;
