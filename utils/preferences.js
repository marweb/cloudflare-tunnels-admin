const fs = require('fs-extra');
const os = require('os');
const path = require('path');
const { getPreferencesPath, getAppDataDir } = require('./appPaths');

function loadPreferences() {
  const prefPath = getPreferencesPath();
  if (!fs.existsSync(prefPath)) {
    return {};
  }
  try {
    return fs.readJsonSync(prefPath);
  } catch (error) {
    // reset on parse error
    fs.writeJsonSync(prefPath, {}, { spaces: 2 });
    return {};
  }
}

function savePreferences(preferences) {
  fs.ensureDirSync(path.dirname(getPreferencesPath()));
  fs.writeJsonSync(getPreferencesPath(), preferences, { spaces: 2 });
}

function getCurrentUserKey() {
  try {
    const userInfo = os.userInfo();
    return userInfo.username || 'default';
  } catch (error) {
    return 'default';
  }
}

function getUserPreferences() {
  const prefs = loadPreferences();
  const userKey = getCurrentUserKey();
  return prefs[userKey] || {};
}

function setUserPreference(key, value) {
  const prefs = loadPreferences();
  const userKey = getCurrentUserKey();
  prefs[userKey] = prefs[userKey] || {};
  prefs[userKey][key] = value;
  savePreferences(prefs);
}

function getUserPreference(key, defaultValue = null) {
  const userPrefs = getUserPreferences();
  if (Object.prototype.hasOwnProperty.call(userPrefs, key)) {
    return userPrefs[key];
  }
  return defaultValue;
}

module.exports = {
  getAppDataDir,
  getUserPreference,
  setUserPreference,
  loadPreferences
};
