const fs = require('fs-extra');
const os = require('os');
const path = require('path');

const APP_DATA_DIR = process.env.APP_DATA_DIR || path.join(os.homedir(), '.cloudflare-tunnels-admin');

function ensureDir(dirPath) {
  fs.ensureDirSync(dirPath);
  return dirPath;
}

function getAppDataDir() {
  return ensureDir(APP_DATA_DIR);
}

function getLocaleDir() {
  return ensureDir(path.join(getAppDataDir(), 'locales'));
}

function getPreferencesPath() {
  return path.join(getAppDataDir(), 'preferences.json');
}

function getAuthSettingsPath() {
  return path.join(getAppDataDir(), 'auth-method.json');
}

module.exports = {
  APP_DATA_DIR,
  getAppDataDir,
  getLocaleDir,
  getPreferencesPath,
  getAuthSettingsPath
};
