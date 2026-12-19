'use strict';

(function exposeCompactMoney(root, factory) {
  const api = factory(
    typeof module === 'object' && module.exports ? require('./currency') : root?.TokenMonitorCurrency,
    typeof module === 'object' && module.exports ? require('./compactTokens') : root?.TokenMonitorCompactTokens
  );
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TokenMonitorCompactMoney = api;
})(typeof window !== 'undefined' ? window : null, function createCompactMoneyApi(currencyApi, compactTokenApi) {
  function normalizeFractionDigits(value) {
    if (value === null || value === undefined || value === '' || value === 'auto') return null;
    const number = Number(value);
    return Number.isFinite(number) ? Math.max(0, Math.min(4, Math.round(number))) : null;
  }

  function formatCompactCurrencyFromUsd(
    value,
    currency = 'USD',
    unitSystem = 'western',
    locale = 'en',
    options = {}
  ) {
    const code = currencyApi.normalizeCurrency(currency);
    const amount = currencyApi.convertUsd(value, code);
    const threshold = compactTokenApi.compactTokenUnitThreshold(unitSystem, locale);
    const fractionDigits = normalizeFractionDigits(options.fractionDigits);

    // Use the full currency label below the compact unit threshold.
    if (options.compact === false || !Number.isFinite(amount) || Math.abs(amount) < threshold) {
      return currencyApi.formatCurrencyFromUsd(value, code, fractionDigits);
    }

    const symbol = currencyApi.CURRENCY_RATES[code].symbol;
    return `${symbol}${compactTokenApi.formatCompactValue(amount, unitSystem, locale, {
      fractionDigits,
      keepTrailingZeros: fractionDigits !== null || options.keepTrailingZeros === true
    })}`;
  }

  return { formatCompactCurrencyFromUsd };
});
