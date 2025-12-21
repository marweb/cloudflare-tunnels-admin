const express = require('express');
const SettingsController = require('../controllers/settingsController');

const router = express.Router();
const controller = new SettingsController();

router.get('/', (req, res) => controller.view(req, res));
router.post('/language', (req, res) => controller.updateLanguage(req, res));
router.post('/translations/reload', (req, res) => controller.reloadTranslations(req, res));
router.get('/translations/diagnostics', (req, res) => controller.diagnostics(req, res));
router.post('/auth-method', (req, res) => controller.updateAuthMethod(req, res));

module.exports = router;
