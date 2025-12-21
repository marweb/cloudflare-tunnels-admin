const { AVAILABLE_LANGUAGES, reloadTranslations, getDiagnostics, setLanguagePreference } = require('../utils/i18n');
const { loadAuthSettings, setAuthMethod } = require('../utils/authStrategy');
const { getLocaleDir } = require('../utils/appPaths');
const logger = require('../utils/logger');

class SettingsController {
  async view(req, res) {
    const authSettings = loadAuthSettings();
    res.render('settings', {
      title: res.locals.t('settings.title'),
      languages: AVAILABLE_LANGUAGES,
      authSettings,
      localeDir: getLocaleDir()
    });
  }

  async updateLanguage(req, res) {
    const { language } = req.body;
    try {
      setLanguagePreference(language);
      res.json({ success: true, language });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }

  async reloadTranslations(req, res) {
    reloadTranslations();
    res.json({ success: true });
  }

  async diagnostics(req, res) {
    const lang = req.query.language || res.locals.currentLanguage;
    const diagnostics = getDiagnostics(lang);
    res.json({ success: true, diagnostics, language: lang });
  }

  async updateAuthMethod(req, res) {
    const { method, token } = req.body;
    try {
      if (method === 'apiToken' && !token) {
        throw new Error('API token is required for token-based authentication');
      }
      const settings = setAuthMethod(method, token);
      res.json({ success: true, settings });
    } catch (error) {
      logger.warn('Auth method update failed', { error: error.message });
      res.status(400).json({ success: false, error: error.message });
    }
  }
}

module.exports = SettingsController;
