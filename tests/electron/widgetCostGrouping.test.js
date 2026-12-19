'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const rendererDir = path.join(__dirname, '..', '..', 'src', 'electron', 'renderer');

test('widget cost labels group whole digits without changing currency precision', () => {
  const app = fs.readFileSync(path.join(rendererDir, 'app.js'), 'utf8');
  const body = app.slice(app.indexOf('function currentCurrency()'), app.indexOf('function setTotalCost('));
  const currencyApi = require('../../src/shared/currency');
  const state = { settings: { currency: 'JPY' } };
  const context = vm.createContext({
    currencyApi, state,
    usageAttributionRowsApi: require('../../src/electron/renderer/usageAttributionRows'),
    formatNumber: (value) => Number(value).toLocaleString('en-US'),
    t: () => 'unpriced tokens'
  });
  vm.runInContext(body, context);
  assert.equal(context.formatCost(185.388, 0), 'JP¥29,291');
  assert.equal(context.formatCost(-185.388, 0), 'JP¥-29,291');
  assert.equal(context.formatCost(185.388, 1200), 'JP¥29,291 + 1,200 unpriced tokens');
  assert.equal(context.formatCost(0, 1200), '— (1,200 unpriced tokens)');
  state.settings.currency = 'KRW';
  assert.equal(context.formatCost(10, 0), '₩13,800');
  state.settings.currency = 'USD';
  assert.equal(context.formatCost(1234.125, 0), '$1,234.13');
  assert.equal(context.formatCost(0.0123, 0), '$0.0123');
});
