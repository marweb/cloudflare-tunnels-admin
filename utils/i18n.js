const fs = require('fs-extra');
const path = require('path');
const { getLocaleDir } = require('./appPaths');
const { getUserPreference, setUserPreference } = require('./preferences');

const DEFAULT_LANGUAGE = 'en';
const AVAILABLE_LANGUAGES = [
  { code: 'en', name: 'English' },
  { code: 'es', name: 'Español' }
];

const defaultLocalesPath = path.join(__dirname, '..', 'locales');
let loadedTranslations = {};
let watchersStarted = false;

function seedDefaultLocales() {
  const targetDir = getLocaleDir();
  AVAILABLE_LANGUAGES.forEach(({ code }) => {
    const targetPath = path.join(targetDir, `${code}.json`);
    const sourcePath = path.join(defaultLocalesPath, `${code}.json`);
    if (!fs.existsSync(targetPath) && fs.existsSync(sourcePath)) {
      fs.copyFileSync(sourcePath, targetPath);
    }
  });
}

function loadTranslationFile(language) {
  const localeDir = getLocaleDir();
  const langPath = path.join(localeDir, `${language}.json`);
  if (!fs.existsSync(langPath)) {
    return {};
  }
  try {
    return fs.readJsonSync(langPath);
  } catch (error) {
    return {};
  }
}

function reloadTranslations() {
  seedDefaultLocales();
  loadedTranslations = {};
  AVAILABLE_LANGUAGES.forEach(({ code }) => {
    loadedTranslations[code] = loadTranslationFile(code);
  });
}

function formatTranslation(text, values) {
  if (!values || typeof text !== 'string') {
    return text;
  }

  return Object.keys(values).reduce((acc, token) =>
    acc.replace(new RegExp(`{${token}}`, 'g'), values[token])
  , text);
}

function getTranslation(language, key, values) {
  const activeTranslations = loadedTranslations[language] || {};
  const fallbackTranslations = loadedTranslations[DEFAULT_LANGUAGE] || {};
  if (Object.prototype.hasOwnProperty.call(activeTranslations, key)) {
    return formatTranslation(activeTranslations[key], values);
  }
  if (Object.prototype.hasOwnProperty.call(fallbackTranslations, key)) {
    return formatTranslation(fallbackTranslations[key], values);
  }
  return key;
}

function getDiagnostics(language) {
  const target = loadedTranslations[language] || {};
  const base = loadedTranslations[DEFAULT_LANGUAGE] || {};
  const missingKeys = Object.keys(base).filter(key => !Object.prototype.hasOwnProperty.call(target, key));
  const unusedKeys = Object.keys(target).filter(key => !Object.prototype.hasOwnProperty.call(base, key));
  return { missingKeys, unusedKeys };
}

function startWatchers() {
  if (watchersStarted || process.env.NODE_ENV === 'production') {
    return;
  }
  watchersStarted = true;
  const localeDir = getLocaleDir();
  fs.watch(localeDir, { persistent: false }, () => reloadTranslations());
}

function i18nMiddleware(req, res, next) {
  if (!Object.keys(loadedTranslations).length) {
    reloadTranslations();
  }
  startWatchers();

  const requestedLang = req.query.lang || getUserPreference('language', DEFAULT_LANGUAGE);
  const currentLanguage = AVAILABLE_LANGUAGES.find(lang => lang.code === requestedLang)?.code || DEFAULT_LANGUAGE;

  res.locals.t = (key, values) => getTranslation(currentLanguage, key, values);
  res.locals.currentLanguage = currentLanguage;
  res.locals.availableLanguages = AVAILABLE_LANGUAGES;
  res.locals.localeDir = getLocaleDir();
  req.t = res.locals.t;
  req.currentLanguage = currentLanguage;

  next();
}

function setLanguagePreference(language) {
  const supported = AVAILABLE_LANGUAGES.some(lang => lang.code === language);
  if (!supported) {
    throw new Error('Language not supported');
  }
  setUserPreference('language', language);
  reloadTranslations();
  return language;
}

module.exports = {
  AVAILABLE_LANGUAGES,
  DEFAULT_LANGUAGE,
  i18nMiddleware,
  reloadTranslations,
  getDiagnostics,
  setLanguagePreference,
  getTranslation
};
