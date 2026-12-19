'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  CURRENCY_CODES,
  convertUsd,
  formatCurrencyFromUsd,
  formatCurrencyAmount,
  currencyFractionDigits,
  normalizeCurrency,
  configureRates,
  resolveEffectiveRates
} = require('../../src/shared/currency');

test('currency options keep USD as the default first option', () => {
  assert.deepEqual(CURRENCY_CODES, ['USD', 'AUD', 'BRL', 'CAD', 'CHF', 'CNY', 'EUR', 'GBP', 'HKD', 'INR', 'JPY', 'KRW', 'SGD', 'TRY', 'TWD']);
  assert.equal(normalizeCurrency(), 'USD');
  assert.equal(normalizeCurrency(''), 'USD');
  assert.equal(normalizeCurrency('twd'), 'TWD');
  assert.equal(normalizeCurrency('krw'), 'KRW');
  assert.equal(normalizeCurrency('jpy'), 'JPY');
  assert.equal(normalizeCurrency('try'), 'TRY');
  assert.equal(normalizeCurrency('zar'), 'USD');
});

test('converts USD costs into supported display currencies (built-in defaults)', () => {
  configureRates(null);
  assert.equal(convertUsd(1, 'USD'), 1);
  assert.equal(convertUsd(1, 'TWD'), 31.5);
  assert.equal(convertUsd(1, 'HKD'), 7.8);
  assert.equal(convertUsd(1, 'CNY'), 6.8);
  assert.equal(convertUsd(1, 'KRW'), 1380);
});

test('formats converted costs with unambiguous symbols (built-in defaults)', () => {
  configureRates(null);
  assert.equal(formatCurrencyFromUsd(1, 'USD'), '$1.00');
  assert.equal(formatCurrencyFromUsd(1, 'TWD'), 'NT$31.50');
  assert.equal(formatCurrencyFromUsd(1, 'HKD'), 'HK$7.80');
  assert.equal(formatCurrencyFromUsd(1, 'CNY'), '¥6.80');
  // The won has no sub-unit, so a converted cost carries no decimals.
  assert.equal(formatCurrencyFromUsd(1, 'KRW'), '₩1,380');
});

test('groups rounded whole digits without moving currency symbols or changing precision', () => {
  configureRates(null);
  assert.equal(formatCurrencyFromUsd(185.388, 'JPY'), 'JP¥29,291');
  assert.equal(formatCurrencyFromUsd(-185.388, 'JPY'), 'JP¥-29,291');
  assert.equal(formatCurrencyFromUsd(10, 'KRW'), '₩13,800');
  assert.equal(formatCurrencyFromUsd(1234.125, 'USD'), '$1,234.13');
  assert.equal(formatCurrencyFromUsd(999.999, 'USD'), '$1,000.00');
  assert.equal(formatCurrencyFromUsd(1_234_567.89, 'USD'), '$1,234,567.89');
  assert.equal(formatCurrencyFromUsd(1500, 'CHF'), 'CHF 1,230.00');
  assert.equal(formatCurrencyFromUsd(-1500, 'CHF'), 'CHF -1,230.00');
  assert.equal(formatCurrencyFromUsd(0.0123, 'USD'), '$0.01');
  assert.equal(formatCurrencyFromUsd(0, 'JPY'), 'JP¥0');
});

test('default two-decimal labels round to the nearest cent', () => {
  assert.equal(formatCurrencyAmount(0, 'HKD'), 'HK$0.00');
  assert.equal(formatCurrencyAmount(0.45, 'HKD'), 'HK$0.45');
  assert.equal(formatCurrencyAmount(0.0049, 'HKD'), 'HK$0.00');
  assert.equal(formatCurrencyAmount(0.005, 'HKD'), 'HK$0.01');
  assert.equal(formatCurrencyAmount(0.008, 'HKD'), 'HK$0.01');
  assert.equal(formatCurrencyAmount(0.015, 'HKD'), 'HK$0.02');
  assert.equal(formatCurrencyAmount(1.005, 'HKD'), 'HK$1.01');
  assert.equal(formatCurrencyAmount(0.01, 'HKD'), 'HK$0.01');
  assert.equal(formatCurrencyAmount(-0.0049, 'HKD'), 'HK$-0.00');
  assert.equal(formatCurrencyAmount(-0.0099, 'HKD'), 'HK$-0.01');
  assert.equal(formatCurrencyAmount(0.0049, 'HKD', 4), 'HK$0.0049');
  assert.equal(formatCurrencyAmount(0.0049, 'HKD', 0), 'HK$0');
  assert.equal(formatCurrencyAmount(0.0049, 'JPY'), 'JP¥0');
});

test('converted costs round display cents without changing conversion precision', () => {
  for (const [code, symbol, rate] of [['USD', '$', 1], ['HKD', 'HK$', 7.8]]) {
    for (const [amount, expected] of [[0.0049, '0.00'], [0.005, '0.01'], [0.008, '0.01'], [0.01, '0.01'], [0.45, '0.45']]) {
      assert.equal(convertUsd(amount / rate, code), amount);
      assert.equal(formatCurrencyFromUsd(amount / rate, code), symbol + expected);
    }
  }
});

test('automatic and fixed precision use the same decimal rounding and grouping', () => {
  for (const [value, expected] of [
    [0.015, '$0.02'], [1.005, '$1.01'], [-0.015, '$-0.02'], [-1.005, '$-1.01'],
    [1234.005, '$1,234.01'], [-1234.005, '$-1,234.01'],
    [0, '$0.00'], [-0.0000001, '$0.00'], [-0.0049, '$-0.00'],
    [Infinity, '$Infinity'], [-Infinity, '$-Infinity']
  ]) {
    const amount = convertUsd(value);
    assert.equal(formatCurrencyAmount(amount), expected);
    assert.equal(formatCurrencyAmount(amount, 'USD', 2), expected);
  }
  assert.equal(formatCurrencyAmount(NaN, 'USD', 2), '$NaN');
  assert.equal(formatCurrencyAmount(1234.5, 'USD', 4), '$1,234.5000');
  assert.equal(formatCurrencyAmount(1234.5, 'JPY'), 'JP¥1,235');
  assert.equal(formatCurrencyAmount(1234.5, 'JPY', 0), 'JP¥1,235');
});

test('recorded amounts use whole yen and won and two decimals for other currencies', () => {
  assert.equal(currencyFractionDigits('krw'), 0);
  assert.equal(currencyFractionDigits('jpy'), 0);
  for (const code of CURRENCY_CODES.filter(code => !['JPY', 'KRW'].includes(code))) {
    assert.equal(currencyFractionDigits(code), 2);
  }
});

test('configureRates overlays active rates and null resets to defaults', () => {
  configureRates({ CNY: 7.25, TWD: 0, HKD: -1, JPY: 150 });
  assert.equal(convertUsd(1, 'CNY'), 7.25);   // valid override applied
  assert.equal(convertUsd(1, 'TWD'), 31.5);   // zero ignored -> default floor
  assert.equal(convertUsd(1, 'HKD'), 7.8);    // negative ignored -> default floor
  configureRates(null);
  assert.equal(convertUsd(1, 'CNY'), 6.8);    // reset to default
});

test('resolveEffectiveRates applies override > fetched > builtIn', () => {
  const eff = resolveEffectiveRates({ CNY: 6.9, TWD: 31.2 }, { CNY: 7.25 });
  assert.equal(eff.CNY, 7.25);  // override wins
  assert.equal(eff.TWD, 31.2);  // fetched used
  assert.equal(eff.HKD, 7.8);   // neither -> builtIn floor
  assert.equal(eff.USD, 1);
});

test('resolveEffectiveRates ignores non-positive / non-finite inputs', () => {
  const eff = resolveEffectiveRates({ CNY: 0 }, { CNY: NaN, TWD: -3 });
  assert.equal(eff.CNY, 6.8);   // 0 fetched + NaN override -> floor
  assert.equal(eff.TWD, 31.5);  // negative override -> floor
});

test('new currencies convert and format with distinct symbols and currency precision', () => {
  configureRates(null);
  for (const [code, rate, text] of [
    ['AUD', 1.44, 'A$14.40'], ['BRL', 5.51, 'R$55.10'],
    ['CAD', 1.41, 'CA$14.10'], ['CHF', 0.82, 'CHF 8.20'],
    ['EUR', 0.89, '€8.90'], ['GBP', 0.74, '£7.40'],
    ['INR', 93.62, '₹936.20'], ['JPY', 158, 'JP¥1,580'], ['SGD', 1.28, 'S$12.80'],
    ['TRY', 51.03, '₺510.30']
  ]) {
    assert.equal(convertUsd(1, code), rate);
    assert.equal(formatCurrencyFromUsd(10, code), text);
  }
  configureRates({ JPY: 160 });
  assert.equal(formatCurrencyFromUsd(1, 'JPY'), 'JP¥160');
  configureRates(null);
});

test('Main currency selector matches the shared USD-first alphabetical order', () => {
  const html = require('node:fs').readFileSync(require('node:path').join(__dirname, '../../src/electron/renderer/index.html'), 'utf8');
  const select = html.match(/<select id="currencyInput">([\s\S]*?)<\/select>/)[1];
  const codes = Array.from(select.matchAll(/<option value="([A-Z]+)"/g), match => match[1]);
  assert.deepEqual(codes, CURRENCY_CODES);
});
