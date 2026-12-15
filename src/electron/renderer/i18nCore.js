// @ts-check
'use strict';

(function exposeI18n(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) Object.assign(root, { TokenMonitorI18n: api });
})(typeof window !== 'undefined' ? window : null, function createI18nApi() {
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

  /** @type {Record<string, Record<string, string>>} */
  const MESSAGES = {};

  /** @param {unknown} value */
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

  /** @param {unknown} value */
  function normalizeLanguage(value) {
    const raw = String(value || '').replace(/_/g, '-').trim();
    const lower = raw.toLowerCase();
    if (lower === 'auto') return 'auto';
    return localeFromTag(raw) || 'auto';
  }

  /** @param {unknown} language @param {unknown} [preferredLanguages] */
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
  /** @param {unknown} [preferredLanguages] */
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
  /** @param {string} locale @param {string} key @param {string} [platform] */
  function platformMessage(locale, key, platform) {
    const keys = platform ? [`${key}@${platform}`, key] : [key];
    for (const language of locale === 'en' ? ['en'] : [locale, 'en']) {
      const dictionary = MESSAGES[language];
      for (const candidate of keys) {
        if (dictionary?.[candidate] !== undefined) return dictionary[candidate];
      }
    }
    return undefined;
  }

  // Placeholders every platform-aware string may use without the caller passing
  // them. `devtoolsKeys` is how to open DevTools in the user's browser, which the
  // many cookie/Network setup steps (static `data-i18n` nodes) share.
  /** @type {Record<string, Record<string, string>>} */
  const PLATFORM_PARAMS = {
    default: { devtoolsKeys: 'F12' },
    darwin: { devtoolsKeys: 'Cmd+Opt+I' }
  };

  /** @type {Record<string, string>} */
  const SPANISH_PLURALS = { mes: 'meses', año: 'años' };

  /** @param {unknown} locale @param {string} key @param {Record<string, unknown>} [params] @param {string} [platform] */
  function translate(locale, key, params = {}, platform) {
    const resolved = normalizeLanguage(locale) === 'auto' ? 'en' : normalizeLanguage(locale);
    const template = platformMessage(resolved, key, platform) ?? key;
    // The subscription formatter supplies a singular unit; Spanish cadence
    // phrases need its plural only when the interval spans multiple units.
    const pluralUnit = resolved === 'es' && key === 'settings.subscriptions.everyN' && Number(params.count) !== 1
      ? SPANISH_PLURALS[String(params.unit)] : undefined;
    return String(template).replace(/\{([a-zA-Z0-9_]+)\}/g, (_match, name) => {
      const value = name === 'unit' ? pluralUnit ?? params[name]
        : params[name] ?? (PLATFORM_PARAMS[platform || 'default'] ?? PLATFORM_PARAMS.default)[name];
      return value === undefined || value === null ? '' : String(value);
    });
  }

  /** @param {Document | Element | null} root @param {unknown} locale @param {string} [platform] */
  function applyTranslations(root, locale, platform) {
    const scope = root || (typeof document !== 'undefined' ? document : null);
    if (!scope || typeof scope.querySelectorAll !== 'function') return locale;
    const resolved = normalizeLanguage(locale) === 'auto' ? 'en' : normalizeLanguage(locale);
    const docEl = 'documentElement' in scope ? scope.documentElement : scope.ownerDocument?.documentElement;
    if (docEl?.setAttribute) docEl.setAttribute('lang', resolved);

    for (const el of /** @type {NodeListOf<HTMLElement>} */ (scope.querySelectorAll('[data-i18n]'))) {
      el.textContent = translate(resolved, el.dataset.i18n ?? '', el.dataset.i18nParams ? JSON.parse(el.dataset.i18nParams) : {}, platform);
    }
    for (const el of /** @type {NodeListOf<HTMLElement>} */ (scope.querySelectorAll('[data-i18n-aria-label]'))) {
      const text = translate(resolved, el.dataset.i18nAriaLabel ?? '', {}, platform);
      if (el.setAttribute) el.setAttribute('aria-label', text);
    }
    for (const el of /** @type {NodeListOf<HTMLInputElement>} */ (scope.querySelectorAll('[data-i18n-placeholder]'))) {
      const text = translate(resolved, el.dataset.i18nPlaceholder ?? '', {}, platform);
      el.placeholder = text;
      if (el.setAttribute) el.setAttribute('placeholder', text);
    }
    return resolved;
  }

  return {
    LANGUAGE_OPTIONS,
    MESSAGES,
    applyTranslations,
    normalizeLanguage,
    resolveLocale,
    resolveRegionalLocale,
    translate
  };
});
