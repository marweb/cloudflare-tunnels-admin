const express = require('express');
const router = express.Router();
const logMonitor = require('../utils/logMonitor');
const logger = require('../utils/logger');

/**
 * Log Viewer Routes
 * Provides web interface for viewing and monitoring logs
 */

// Main logs dashboard
router.get('/', async (req, res) => {
  try {
    const availableLogs = await logMonitor.getAvailableLogFiles();
    const auditSummary = await logMonitor.getAuditLogSummary(24);

    res.render('logs/dashboard', {
      title: 'Log Viewer',
      logs: availableLogs,
      auditSummary: auditSummary.success ? auditSummary.events : null
    });
  } catch (error) {
    logger.error('Error loading logs dashboard:', error);
    res.status(500).render('error', {
      title: 'Error',
      error: { message: 'Failed to load logs dashboard' }
    });
  }
});

// View specific log file
router.get('/view/:category/:name', async (req, res) => {
  try {
    const { category, name } = req.params;
    const lines = parseInt(req.query.lines) || 100;

    const availableLogs = await logMonitor.getAvailableLogFiles();
    const logFile = availableLogs.find(
      log => log.category === category && log.name === name
    );

    if (!logFile) {
      return res.status(404).render('error', {
        title: 'Error',
        error: { message: 'Log file not found' }
      });
    }

    const logData = await logMonitor.readLogLines(logFile.path, lines);
    const stats = await logMonitor.getLogStats(logFile.path);

    res.render('logs/viewer', {
      title: `Log Viewer - ${logFile.displayName}`,
      logFile,
      logData,
      stats,
      lines
    });
  } catch (error) {
    logger.error('Error viewing log file:', error);
    res.status(500).render('error', {
      title: 'Error',
      error: { message: 'Failed to view log file' }
    });
  }
});

// API endpoint to get log content (for AJAX)
router.get('/api/content/:category/:name', async (req, res) => {
  try {
    const { category, name } = req.params;
    const lines = parseInt(req.query.lines) || 100;

    const availableLogs = await logMonitor.getAvailableLogFiles();
    const logFile = availableLogs.find(
      log => log.category === category && log.name === name
    );

    if (!logFile) {
      return res.status(404).json({
        success: false,
        error: 'Log file not found'
      });
    }

    const logData = await logMonitor.readLogLines(logFile.path, lines);

    res.json({
      success: true,
      ...logData,
      file: logFile.displayName
    });
  } catch (error) {
    logger.error('Error getting log content:', error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// Search logs
router.post('/api/search', async (req, res) => {
  try {
    const { category, name, pattern, lines } = req.body;

    if (!pattern) {
      return res.status(400).json({
        success: false,
        error: 'Search pattern is required'
      });
    }

    const availableLogs = await logMonitor.getAvailableLogFiles();
    const logFile = availableLogs.find(
      log => log.category === category && log.name === name
    );

    if (!logFile) {
      return res.status(404).json({
        success: false,
        error: 'Log file not found'
      });
    }

    const searchResults = await logMonitor.searchLogs(
      logFile.path,
      pattern,
      lines || 100
    );

    res.json(searchResults);
  } catch (error) {
    logger.error('Error searching logs:', error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// Get log statistics
router.get('/api/stats/:category/:name', async (req, res) => {
  try {
    const { category, name } = req.params;

    const availableLogs = await logMonitor.getAvailableLogFiles();
    const logFile = availableLogs.find(
      log => log.category === category && log.name === name
    );

    if (!logFile) {
      return res.status(404).json({
        success: false,
        error: 'Log file not found'
      });
    }

    const stats = await logMonitor.getLogStats(logFile.path);

    res.json({
      success: true,
      stats
    });
  } catch (error) {
    logger.error('Error getting log stats:', error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// Get audit summary
router.get('/api/audit-summary', async (req, res) => {
  try {
    const hours = parseInt(req.query.hours) || 24;
    const summary = await logMonitor.getAuditLogSummary(hours);

    res.json(summary);
  } catch (error) {
    logger.error('Error getting audit summary:', error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// Download log file
router.get('/download/:category/:name', async (req, res) => {
  try {
    const { category, name } = req.params;

    const availableLogs = await logMonitor.getAvailableLogFiles();
    const logFile = availableLogs.find(
      log => log.category === category && log.name === name
    );

    if (!logFile) {
      return res.status(404).json({
        success: false,
        error: 'Log file not found'
      });
    }

    res.download(logFile.path, `${name}-${Date.now()}.log`);
  } catch (error) {
    logger.error('Error downloading log file:', error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// Real-time log streaming via WebSocket (handled in app.js)
// This route just provides the streaming page
router.get('/stream/:category/:name', async (req, res) => {
  try {
    const { category, name } = req.params;

    const availableLogs = await logMonitor.getAvailableLogFiles();
    const logFile = availableLogs.find(
      log => log.category === category && log.name === name
    );

    if (!logFile) {
      return res.status(404).render('error', {
        title: 'Error',
        error: { message: 'Log file not found' }
      });
    }

    res.render('logs/stream', {
      title: `Log Stream - ${logFile.displayName}`,
      logFile
    });
  } catch (error) {
    logger.error('Error loading log stream:', error);
    res.status(500).render('error', {
      title: 'Error',
      error: { message: 'Failed to load log stream' }
    });
  }
});

module.exports = router;
