'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

// Local timestamps belong in the multi-zone suite, separate from label parity.
test('stale source rows show local capture time, names and per-source progress in every language', () => {
  const { staleSourceText } = require('../../src/electron/renderer/clientStatusPresentation');
  const { MESSAGES, translate } = require('../../src/electron/renderer/i18n');
  const lastSuccessAt = '2026-12-28T08:15:00Z';
  for (const locale of Object.keys(MESSAGES)) {
    const t = (key, params) => translate(locale, key, params);
    const text = staleSourceText([
      { client: 'claude', lastSuccessAt, catchingUp: true },
      { client: 'other', lastSuccessAt: null, catchingUp: false }
    ], { claude: 'Claude Code' }, locale, t);
    const time = new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'short' }).format(new Date(lastSuccessAt));
    const [first, second] = text.split('\n');
    assert.ok(first.includes('Claude Code') && first.includes(time) && first.includes(t('status.catchingUp')), locale);
    assert.ok(second.includes('other') && second.includes(t('status.noCapture')) && !second.includes(t('status.catchingUp')), locale);
    assert.equal(staleSourceText([], {}, locale, t), '');
  }
});
