const express = require('express');
const router = express.Router();
const TunnelController = require('../controllers/tunnelController');
const { validate, schemas } = require('../utils/validation');

const tunnelController = new TunnelController();

// Create tunnel
router.post('/tunnels', validate(schemas.createTunnel), async (req, res) => {
  await tunnelController.createTunnel(req, res);
});

// Start tunnel
router.post('/tunnels/:name/start', async (req, res) => {
  await tunnelController.startTunnel(req, res);
});

// Stop tunnel
router.post('/tunnels/:name/stop', async (req, res) => {
  await tunnelController.stopTunnel(req, res);
});

// Restart tunnel
router.post('/tunnels/:name/restart', async (req, res) => {
  await tunnelController.restartTunnel(req, res);
});

// Delete tunnel
router.delete('/tunnels/:name', async (req, res) => {
  await tunnelController.deleteTunnel(req, res);
});

// Toggle auto-start for tunnel
router.post('/tunnels/:name/autostart', validate(schemas.toggleAutoStart), async (req, res) => {
  await tunnelController.toggleAutoStart(req, res);
});

// Get tunnel status
router.get('/tunnels/:name/status', async (req, res) => {
  await tunnelController.getTunnelStatus(req, res);
});

// Get tunnel logs
router.get('/tunnels/:name/logs', validate(schemas.logsQuery, 'query'), async (req, res) => {
  await tunnelController.getTunnelLogs(req, res);
});

// Install cloudflared
router.post('/install-cloudflared', async (req, res) => {
  await tunnelController.installCloudflared(req, res);
});

// Execute terminal command
router.post('/terminal/execute', validate(schemas.terminalCommand), async (req, res) => {
  await tunnelController.executeTerminalCommand(req, res);
});

module.exports = router;
