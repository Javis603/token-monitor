// @ts-check
'use strict';

/** @typedef {{ fractionDigits?: number | string | null, style?: string, keepTrailingZeros?: boolean }} CompactOptions */

(function exposeCompactTokens(/** @type {any} */ root, /** @type {() => any} */ factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TokenMonitorCompactTokens = api;
})(typeof window !== 'undefined' ? window : null, function createCompactTokensApi() {
  const WESTERN_UNITS = [
    { divisor: 1e3, suffix: 'K' },
    { divisor: 1e6, suffix: 'M' },
    { divisor: 1e9, suffix: 'B' },
    { divisor: 1e12, suffix: 'T' }
  ];

  /** @param {unknown} [value] */
  function normalizeCompactTokenUnits(value) {
    return value === 'localized' ? 'localized' : 'western';
  }

  /** @param {string | null} [locale] */
  function normalizedLocale(locale) {
    return String(locale || '').replace(/_/g, '-').toLowerCase();
  }

  /** @param {string | null} [locale] */
  function supportsLocalizedCompactTokenUnits(locale) {
    return /^(zh|ja|ko)(?:-|$)/.test(normalizedLocale(locale));
  }

  /** @param {unknown} [unitSystem] @param {string | null} [locale] */
  function effectiveCompactTokenUnits(unitSystem, locale) {
    const normalized = normalizeCompactTokenUnits(unitSystem);
    return normalized === 'localized' && supportsLocalizedCompactTokenUnits(locale)
      ? 'localized'
      : 'western';
  }

  /** @param {string | null} [locale] */
  function localizedSuffixes(locale) {
    const language = normalizedLocale(locale);
    if (language.startsWith('ko')) return ['만', '억', '조'];
    const isSimplifiedChinese = language.startsWith('zh-hans')
      || /^(?:zh)(?:-[a-z0-9]+)*-(?:cn|sg|my)(?:-|$)/.test(language);
    // 兆 can also mean a million in mainland China.
    if (isSimplifiedChinese) return ['万', '亿', '万亿'];
    if (language.startsWith('ja')) return ['万', '億', '兆'];
    return ['萬', '億', '兆'];
  }

  /** @param {unknown} unitSystem @param {string | null} [locale] */
  function unitsFor(unitSystem, locale) {
    if (effectiveCompactTokenUnits(unitSystem, locale) !== 'localized') return WESTERN_UNITS;
    return localizedSuffixes(locale).map((suffix, index) => ({ divisor: 1e4 ** (index + 1), suffix }));
  }

  /** @param {string} unitSystem @param {number} unitIndex @param {number} scaled @param {CompactOptions} options */
  function decimalsFor(unitSystem, unitIndex, scaled, options = {}) {
    if (options.fractionDigits !== null && options.fractionDigits !== '') {
      const requested = Number(options.fractionDigits);
      if (Number.isFinite(requested)) return Math.max(0, Math.min(4, Math.round(requested)));
    }
    if (unitSystem === 'localized') return Math.abs(scaled) < 10 ? 2 : 1;
    if (options.style === 'tray') return unitIndex >= 2 ? 2 : 1;
    return 1;
  }

  /** @param {unknown} value @param {unknown} [unitSystem] @param {string | null} [locale] @param {CompactOptions} [options] */
  function formatCompactValue(value, unitSystem = 'western', locale = 'en', options = {}) {
    const requested = normalizeCompactTokenUnits(unitSystem);
    const effective = effectiveCompactTokenUnits(requested, locale);
    const num = Number(value || 0);
    const abs = Math.abs(num);
    const units = unitsFor(effective, locale);
    let unitIndex = -1;
    for (let index = units.length - 1; index >= 0; index -= 1) {
      if (abs >= units[index].divisor) {
        unitIndex = index;
        break;
      }
    }
    if (unitIndex < 0) {
      const requestedDigits = Number(options.fractionDigits);
      if (options.fractionDigits !== null
        && options.fractionDigits !== ''
        && Number.isFinite(requestedDigits)) {
        return num.toFixed(Math.max(0, Math.min(4, Math.round(requestedDigits))));
      }
      return String(num);
    }

    const formatScaled = () => {
      const scaled = num / units[unitIndex].divisor;
      const digits = decimalsFor(effective, unitIndex, scaled, options);
      return scaled.toFixed(digits);
    };
    let display = formatScaled();
    const promotionBoundary = effective === 'localized' ? 10000 : 1000;
    if (Math.abs(Number(display)) >= promotionBoundary && unitIndex < units.length - 1) {
      unitIndex += 1;
      display = formatScaled();
    }

    const keepTrailingZeros = options.keepTrailingZeros === true
      || (options.style === 'tray' && effective === 'western');
    if (!keepTrailingZeros && display.includes('.')) display = display.replace(/\.?0+$/, '');
    return `${display}${units[unitIndex].suffix}`;
  }

  /** @param {unknown} value @param {unknown} [unitSystem] @param {string | null} [locale] @param {CompactOptions} [options] */
  function formatCompactTokens(value, unitSystem = 'western', locale = 'en', options = {}) {
    return formatCompactValue(Math.round(Number(value || 0)), unitSystem, locale, options);
  }

  /** @param {unknown} [unitSystem] @param {string | null} [locale] */
  function compactTokenUnitThreshold(unitSystem, locale) {
    return effectiveCompactTokenUnits(unitSystem, locale) === 'localized' ? 1e4 : 1e3;
  }

  return {
    compactTokenUnitThreshold,
    effectiveCompactTokenUnits,
    formatCompactTokens,
    formatCompactValue,
    normalizeCompactTokenUnits,
    supportsLocalizedCompactTokenUnits
  };
});
