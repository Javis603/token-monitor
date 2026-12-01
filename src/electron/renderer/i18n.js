'use strict';

(function exposeI18n(root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TokenMonitorI18n = api;
})(typeof window !== 'undefined' ? window : null, function createI18nApi(root) {
  const LANGUAGE_OPTIONS = [
    { value: 'auto', labelKey: 'settings.language.auto' },
    { value: 'en', labelKey: 'settings.language.english' },
    { value: 'zh-TW', labelKey: 'settings.language.zhTW' },
    { value: 'zh-CN', labelKey: 'settings.language.zhCN' },
    { value: 'ko', labelKey: 'settings.language.korean' },
    { value: 'ja', labelKey: 'settings.language.japanese' },
    { value: 'pt-BR', labelKey: 'settings.language.portugueseBR' },
    { value: 'es', labelKey: 'settings.language.spanish' }
  ];

  const SUPPORTED_LOCALES = ['en', 'zh-TW', 'zh-CN', 'ko', 'ja', 'es', 'pt-BR'];
  const SUPPORTED_LOCALE_SET = new Set(SUPPORTED_LOCALES);
  const isNode = typeof module === 'object' && Boolean(module.exports) && typeof require === 'function';

  // Capture the script directory while <script src="...i18n.js"> executes so
  // preload-free test fixtures can still locate sibling locales/*.json files.
  const browserScriptBaseUrl = (() => {
    const doc = root?.document;
    if (!doc) return '';
    const src = doc.currentScript?.src || doc.baseURI || '';
    if (!src) return '';
    try {
      return new URL('.', src).href;
    } catch (_) {
      return '';
    }
  })();

  const registeredDictionaries = Object.create(null);
  let activeEn = null;
  let activeOtherLocale = null;
  let activeOtherDict = null;

  function readLocaleJsonRaw(locale) {
    if (!isNode || !SUPPORTED_LOCALE_SET.has(locale)) return null;
    const fs = require('node:fs');
    const path = require('node:path');
    try {
      return fs.readFileSync(path.join(__dirname, 'locales', `${locale}.json`), 'utf8');
    } catch (_) {
      return null;
    }
  }

  function loadDictionary(locale) {
    if (!SUPPORTED_LOCALE_SET.has(locale)) return null;
    if (registeredDictionaries[locale]) return registeredDictionaries[locale];
    if (isNode) {
      const raw = readLocaleJsonRaw(locale);
      if (!raw) return null;
      try {
        return JSON.parse(raw);
      } catch (_) {
        return null;
      }
    }
    const loader = root?.tokenMonitorI18nLoader;
    if (typeof loader === 'function') {
      try {
        const result = loader(locale);
        if (typeof result === 'string') return JSON.parse(result);
        if (result && typeof result === 'object') return result;
      } catch (_) {}
    }
    const XHR = root?.XMLHttpRequest;
    if (browserScriptBaseUrl && typeof XHR === 'function') {
      try {
        const xhr = new XHR();
        xhr.open('GET', `${browserScriptBaseUrl}locales/${locale}.json`, false);
        xhr.send(null);
        if ((xhr.status === 200 || xhr.status === 0) && xhr.responseText) {
          return JSON.parse(xhr.responseText);
        }
      } catch (_) {}
    }
    return null;
  }

  function evictOtherLocale() {
    activeOtherLocale = null;
    activeOtherDict = null;
  }

  function getDictionary(locale) {
    if (!SUPPORTED_LOCALE_SET.has(locale)) return null;
    if (registeredDictionaries[locale]) return registeredDictionaries[locale];
    if (locale === 'en') {
      if (!activeEn) activeEn = loadDictionary('en');
      return activeEn;
    }
    if (activeOtherLocale === locale && activeOtherDict) return activeOtherDict;
    const loaded = loadDictionary(locale);
    if (loaded) {
      activeOtherLocale = locale;
      activeOtherDict = loaded;
    }
    return loaded;
  }

  function registerLocale(locale, dict) {
    if (!SUPPORTED_LOCALE_SET.has(locale) || !dict || typeof dict !== 'object') return;
    registeredDictionaries[locale] = dict;
  }

  function resetLocaleCache() {
    activeEn = null;
    evictOtherLocale();
  }

  function loadedLocales() {
    const loaded = [];
    if (activeEn) loaded.push('en');
    if (activeOtherLocale && activeOtherDict) loaded.push(activeOtherLocale);
    return loaded.sort();
  }

  // Lazy dictionary surface: enumerating keys never parses locales, and
  // accessing MESSAGES[locale] loads through the single-active cache.
  const MESSAGES = {};
  for (const locale of SUPPORTED_LOCALES) {
    Object.defineProperty(MESSAGES, locale, {
      enumerable: true,
      configurable: true,
      get() {
        return getDictionary(locale);
      }
    });
  }

  function localeFromTag(value) {
    const tag = String(value || '').replace(/_/g, '-').trim().toLowerCase();
    if (!tag) return null;
    if (tag === 'zh') return 'zh-TW';
    if (tag.startsWith('zh-hant') || /-(tw|hk|mo)\b/.test(tag)) return 'zh-TW';
    if (tag.startsWith('zh-hans') || /-(cn|sg|my)\b/.test(tag)) return 'zh-CN';
    if (tag === 'zh-tw') return 'zh-TW';
    if (tag === 'zh-cn') return 'zh-CN';
    if (tag === 'ko' || tag.startsWith('ko-') || tag === 'kr') return 'ko';
    if (tag === 'ja' || tag.startsWith('ja-')) return 'ja';
    if (tag === 'pt' || tag.startsWith('pt-')) return 'pt-BR';
    if (tag === 'es' || tag.startsWith('es-')) return 'es';
    if (tag === 'en' || tag.startsWith('en-')) return 'en';
    return null;
  }

  function normalizeLanguage(value) {
    const raw = String(value || '').replace(/_/g, '-').trim();
    const lower = raw.toLowerCase();
    if (lower === 'auto') return 'auto';
    return localeFromTag(raw) || 'auto';
  }

  function resolveLocale(language, preferredLanguages) {
    const normalized = normalizeLanguage(language);
    if (normalized !== 'auto') return normalized;
    const languages = Array.isArray(preferredLanguages) ? preferredLanguages : [preferredLanguages];
    for (const item of languages) {
      const locale = localeFromTag(item);
      if (locale) return locale;
    }
    return 'en';
  }

  // Translation dictionaries intentionally collapse regional variants such as
  // en-GB to `en`. Calendar rules must keep that region, though: it determines
  // whether a locale's week starts on Sunday or Monday.
  function resolveRegionalLocale(preferredLanguages) {
    const languages = Array.isArray(preferredLanguages) ? preferredLanguages : [preferredLanguages];
    for (const item of languages) {
      const tag = String(item || '').replace(/_/g, '-').trim();
      if (!tag || tag.toLowerCase() === 'auto') continue;
      try {
        return new Intl.Locale(tag).toString();
      } catch (_) { /* try the next regional preference */ }
    }
    return 'en';
  }

  // Copy that names OS-specific UI ("menu bar" vs "system tray", Cmd vs Ctrl)
  // has a base entry for the general case plus `key@<process.platform>` entries
  // for the platforms that differ. Without a platform, callers get the base.
  function platformMessage(locale, key, platform) {
    const keys = platform ? [`${key}@${platform}`, key] : [key];
    const primary = getDictionary(locale);
    for (const candidate of keys) {
      if (primary?.[candidate] !== undefined) return primary[candidate];
    }
    if (locale !== 'en') {
      const fallback = getDictionary('en');
      for (const candidate of keys) {
        if (fallback?.[candidate] !== undefined) return fallback[candidate];
      }
    }
    return undefined;
  }

  // Placeholders every platform-aware string may use without the caller passing
  // them. `devtoolsKeys` is how to open DevTools in the user's browser, which the
  // many cookie/Network setup steps (static `data-i18n` nodes) share.
  const PLATFORM_PARAMS = {
    default: { devtoolsKeys: 'F12' },
    darwin: { devtoolsKeys: 'Cmd+Opt+I' }
  };

  function translate(locale, key, params = {}, platform) {
    const resolved = normalizeLanguage(locale) === 'auto' ? 'en' : normalizeLanguage(locale);
    if (resolved === 'en') evictOtherLocale();
    else activeEn = null;
    const template = platformMessage(resolved, key, platform) ?? key;
    // The subscription formatter supplies a singular unit; Spanish cadence
    // phrases need its plural only when the interval spans multiple units.
    const pluralUnit = resolved === 'es' && key === 'settings.subscriptions.everyN' && Number(params.count) !== 1
      ? { mes: 'meses', año: 'años' }[params.unit] : undefined;
    return String(template).replace(/\{([a-zA-Z0-9_]+)\}/g, (_match, name) => {
      const value = name === 'unit' ? pluralUnit ?? params[name]
        : params[name] ?? (PLATFORM_PARAMS[platform] ?? PLATFORM_PARAMS.default)[name];
      return value === undefined || value === null ? '' : String(value);
    });
  }

  function applyTranslations(rootNode, locale, platform) {
    const scope = rootNode || (typeof document !== 'undefined' ? document : null);
    if (!scope || typeof scope.querySelectorAll !== 'function') return locale;
    const resolved = normalizeLanguage(locale) === 'auto' ? 'en' : normalizeLanguage(locale);
    if (resolved === 'en') evictOtherLocale();
    else activeEn = null;
    const docEl = scope.documentElement || scope.ownerDocument?.documentElement;
    if (docEl?.setAttribute) docEl.setAttribute('lang', resolved);

    for (const el of scope.querySelectorAll('[data-i18n]')) {
      el.textContent = translate(resolved, el.dataset.i18n, el.dataset.i18nParams ? JSON.parse(el.dataset.i18nParams) : {}, platform);
    }
    for (const el of scope.querySelectorAll('[data-i18n-aria-label]')) {
      const text = translate(resolved, el.dataset.i18nAriaLabel, {}, platform);
      if (el.setAttribute) el.setAttribute('aria-label', text);
    }
    for (const el of scope.querySelectorAll('[data-i18n-placeholder]')) {
      const text = translate(resolved, el.dataset.i18nPlaceholder, {}, platform);
      el.placeholder = text;
      if (el.setAttribute) el.setAttribute('placeholder', text);
    }
    return resolved;
  }

  return {
    LANGUAGE_OPTIONS,
    MESSAGES,
    SUPPORTED_LOCALES,
    applyTranslations,
    loadedLocales,
    normalizeLanguage,
    readLocaleJsonRaw,
    registerLocale,
    resetLocaleCache,
    resolveLocale,
    resolveRegionalLocale,
    translate
  };
});
