const fs = require('fs-extra');
const path = require('path');
const { promisify } = require('util');
const exec = promisify(require('child_process').exec);
const logger = require('./logger');

/**
 * Log Monitoring System
 * Provides real-time log viewing and analysis capabilities
 */

const LOG_DIR = process.env.LOG_DIR || path.join(process.cwd(), 'logs');
const AUDIT_LOG_DIR = process.env.AUDIT_LOG_DIR || path.join(LOG_DIR, 'audit');
fs.ensureDirSync(LOG_DIR);
fs.ensureDirSync(AUDIT_LOG_DIR);

/**
 * Available log files
 */
const LOG_FILES = {
  application: {
    combined: path.join(LOG_DIR, 'combined.log'),
    error: path.join(LOG_DIR, 'error.log')
  },
  audit: {
    audit: path.join(AUDIT_LOG_DIR, 'audit.log'),
    security: path.join(AUDIT_LOG_DIR, 'security.log')
  },
  cloudflared: path.join(LOG_DIR, 'cloudflared')
};

/**
 * Get list of available log files
 */
async function getAvailableLogFiles() {
  const files = [];

  // Application logs
  for (const [key, filepath] of Object.entries(LOG_FILES.application)) {
    if (await fs.pathExists(filepath)) {
      const stats = await fs.stat(filepath);
      files.push({
        name: key,
        category: 'application',
        path: filepath,
        size: stats.size,
        modified: stats.mtime,
        displayName: `Application - ${key.charAt(0).toUpperCase() + key.slice(1)}`
      });
    }
  }

  // Audit logs
  for (const [key, filepath] of Object.entries(LOG_FILES.audit)) {
    if (await fs.pathExists(filepath)) {
      const stats = await fs.stat(filepath);
      files.push({
        name: key,
        category: 'audit',
        path: filepath,
        size: stats.size,
        modified: stats.mtime,
        displayName: `Audit - ${key.charAt(0).toUpperCase() + key.slice(1)}`
      });
    }
  }

  // Cloudflared tunnel logs
  if (await fs.pathExists(LOG_FILES.cloudflared)) {
    const tunnelLogs = await fs.readdir(LOG_FILES.cloudflared);
    for (const logFile of tunnelLogs) {
      if (logFile.endsWith('.log')) {
        const filepath = path.join(LOG_FILES.cloudflared, logFile);
        const stats = await fs.stat(filepath);
        const tunnelName = logFile.replace('cloudflared-', '').replace('.log', '');
        files.push({
          name: logFile,
          category: 'tunnel',
          path: filepath,
          size: stats.size,
          modified: stats.mtime,
          displayName: `Tunnel - ${tunnelName}`,
          tunnelName
        });
      }
    }
  }

  return files;
}

/**
 * Read last N lines from a log file
 */
async function readLogLines(filepath, lines = 100) {
  try {
    if (!await fs.pathExists(filepath)) {
      return { success: false, error: 'Log file not found' };
    }

    // Use tail command for efficiency with large files
    const { stdout } = await exec(`tail -n ${lines} "${filepath}"`);

    return {
      success: true,
      lines: stdout.split('\n').filter(line => line.trim()),
      count: stdout.split('\n').filter(line => line.trim()).length
    };
  } catch (error) {
    logger.error('Error reading log file:', { filepath, error: error.message });
    return { success: false, error: error.message };
  }
}

/**
 * Search logs for specific pattern
 */
async function searchLogs(filepath, pattern, lines = 100) {
  try {
    if (!await fs.pathExists(filepath)) {
      return { success: false, error: 'Log file not found' };
    }

    // Use grep for efficient searching
    const { stdout } = await exec(`grep -i "${pattern}" "${filepath}" | tail -n ${lines}`);

    const results = stdout.split('\n').filter(line => line.trim());

    return {
      success: true,
      pattern,
      results,
      count: results.length
    };
  } catch (error) {
    // grep returns exit code 1 if no matches found
    if (error.code === 1) {
      return {
        success: true,
        pattern,
        results: [],
        count: 0
      };
    }

    logger.error('Error searching log file:', { filepath, pattern, error: error.message });
    return { success: false, error: error.message };
  }
}

/**
 * Parse JSON log line
 */
function parseLogLine(line) {
  try {
    // Try to parse as JSON (Winston logs)
    return JSON.parse(line);
  } catch {
    // If not JSON, return as plain text
    return { message: line, raw: true };
  }
}

/**
 * Get log statistics
 */
async function getLogStats(filepath) {
  try {
    if (!await fs.pathExists(filepath)) {
      return null;
    }

    const stats = await fs.stat(filepath);

    // Count lines
    const { stdout: lineCount } = await exec(`wc -l < "${filepath}"`);

    // Get first and last log entry timestamps (for JSON logs)
    let firstEntry = null;
    let lastEntry = null;

    try {
      const { stdout: firstLine } = await exec(`head -n 1 "${filepath}"`);
      const { stdout: lastLine } = await exec(`tail -n 1 "${filepath}"`);

      firstEntry = parseLogLine(firstLine.trim());
      lastEntry = parseLogLine(lastLine.trim());
    } catch (err) {
      // Not JSON logs, skip timestamp extraction
    }

    return {
      size: stats.size,
      sizeFormatted: formatBytes(stats.size),
      lines: parseInt(lineCount.trim()),
      modified: stats.mtime,
      created: stats.birthtime,
      firstEntry: firstEntry?.timestamp || null,
      lastEntry: lastEntry?.timestamp || null
    };
  } catch (error) {
    logger.error('Error getting log stats:', { filepath, error: error.message });
    return null;
  }
}

/**
 * Get audit log summary
 */
async function getAuditLogSummary(hours = 24) {
  try {
    const auditLogPath = LOG_FILES.audit.audit;

    if (!await fs.pathExists(auditLogPath)) {
      return { success: false, error: 'Audit log not found' };
    }

    // Get logs from last N hours
    const cutoffTime = new Date(Date.now() - hours * 60 * 60 * 1000);
    const cutoffStr = cutoffTime.toISOString().split('T')[0]; // YYYY-MM-DD

    const { stdout } = await exec(`grep "${cutoffStr}" "${auditLogPath}" || true`);
    const lines = stdout.split('\n').filter(line => line.trim());

    // Parse and categorize events
    const events = {
      total: 0,
      authentication: { success: 0, failed: 0, logout: 0 },
      tunnels: { create: 0, delete: 0, start: 0, stop: 0 },
      security: { xss: 0, csrf: 0, injection: 0, unauthorized: 0 },
      system: []
    };

    for (const line of lines) {
      try {
        const log = JSON.parse(line);
        events.total++;

        if (log.event) {
          if (log.event.includes('auth.login.success')) events.authentication.success++;
          if (log.event.includes('auth.login.failed')) events.authentication.failed++;
          if (log.event.includes('auth.logout')) events.authentication.logout++;

          if (log.event.includes('tunnel.create')) events.tunnels.create++;
          if (log.event.includes('tunnel.delete')) events.tunnels.delete++;
          if (log.event.includes('tunnel.start')) events.tunnels.start++;
          if (log.event.includes('tunnel.stop')) events.tunnels.stop++;

          if (log.event.includes('security.xss')) events.security.xss++;
          if (log.event.includes('security.csrf')) events.security.csrf++;
          if (log.event.includes('security.injection')) events.security.injection++;
          if (log.event.includes('security.unauthorized')) events.security.unauthorized++;
        }
      } catch (e) {
        // Skip malformed lines
      }
    }

    return {
      success: true,
      period: `Last ${hours} hours`,
      events
    };
  } catch (error) {
    logger.error('Error getting audit summary:', { error: error.message });
    return { success: false, error: error.message };
  }
}

/**
 * Stream log file (for real-time viewing)
 */
function streamLog(filepath, callback) {
  const tail = require('child_process').spawn('tail', ['-f', '-n', '50', filepath]);

  tail.stdout.on('data', (data) => {
    const lines = data.toString().split('\n').filter(line => line.trim());
    lines.forEach(line => callback(null, line));
  });

  tail.stderr.on('data', (data) => {
    callback(new Error(data.toString()), null);
  });

  tail.on('error', (error) => {
    callback(error, null);
  });

  return tail;
}

/**
 * Format bytes to human readable
 */
function formatBytes(bytes, decimals = 2) {
  if (bytes === 0) return '0 Bytes';

  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];

  const i = Math.floor(Math.log(bytes) / Math.log(k));

  return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
}

/**
 * Clear old log files (rotation/cleanup)
 */
async function cleanupOldLogs(daysToKeep = 30) {
  try {
    const cutoffTime = Date.now() - (daysToKeep * 24 * 60 * 60 * 1000);
    let deletedCount = 0;

    // Check all log directories
    const directories = [LOG_DIR, AUDIT_LOG_DIR, LOG_FILES.cloudflared];

    for (const dir of directories) {
      if (!await fs.pathExists(dir)) continue;

      const files = await fs.readdir(dir);

      for (const file of files) {
        if (!file.endsWith('.log') && !file.endsWith('.log.1')) continue;

        const filepath = path.join(dir, file);
        const stats = await fs.stat(filepath);

        if (stats.mtime.getTime() < cutoffTime) {
          await fs.remove(filepath);
          deletedCount++;
          logger.info(`Deleted old log file: ${filepath}`);
        }
      }
    }

    return { success: true, deletedCount };
  } catch (error) {
    logger.error('Error cleaning up logs:', { error: error.message });
    return { success: false, error: error.message };
  }
}

module.exports = {
  getAvailableLogFiles,
  readLogLines,
  searchLogs,
  parseLogLine,
  getLogStats,
  getAuditLogSummary,
  streamLog,
  cleanupOldLogs,
  formatBytes,
  LOG_DIR,
  AUDIT_LOG_DIR,
  LOG_FILES
};
