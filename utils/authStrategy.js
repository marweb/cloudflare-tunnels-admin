const fs = require('fs-extra');
const { getAuthSettingsPath, getAppDataDir } = require('./appPaths');

const AUTH_METHODS = {
  BROWSER: 'browser',
  API_TOKEN: 'apiToken'
};

function loadAuthSettings() {
  const settingsPath = getAuthSettingsPath();
  if (!fs.existsSync(settingsPath)) {
    return { method: AUTH_METHODS.BROWSER, token: '' };
  }

  try {
    const data = fs.readJsonSync(settingsPath);
    return {
      method: data.method || AUTH_METHODS.BROWSER,
      token: data.token || ''
    };
  } catch (error) {
    return { method: AUTH_METHODS.BROWSER, token: '' };
  }
}

function saveAuthSettings(settings) {
  fs.ensureDirSync(getAppDataDir());
  fs.writeJsonSync(getAuthSettingsPath(), settings, { spaces: 2 });
}

function setAuthMethod(method, token = '') {
  if (!Object.values(AUTH_METHODS).includes(method)) {
    throw new Error('Unsupported authentication method');
  }
  const settings = { method, token: method === AUTH_METHODS.API_TOKEN ? token : '' };
  saveAuthSettings(settings);
  return settings;
}

function getAuthArgs() {
  const { method, token } = loadAuthSettings();
  if (method === AUTH_METHODS.API_TOKEN && token) {
    return ['--api-token', token];
  }
  return [];
}

module.exports = {
  AUTH_METHODS,
  loadAuthSettings,
  saveAuthSettings,
  setAuthMethod,
  getAuthArgs
};
