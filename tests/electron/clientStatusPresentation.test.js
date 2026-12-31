'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { clientStatusTag } = require('../../src/electron/renderer/clientStatusPresentation');

test('active and waiting share labels across clients', () => {
  assert.deepEqual(clientStatusTag('claude', 'active'), { key: 'settings.tools.status.active', tone: 'ok' });
  assert.deepEqual(clientStatusTag('cursor', 'active'), { key: 'settings.tools.status.active', tone: 'ok' });
  assert.deepEqual(clientStatusTag('opencode', 'waiting'), { key: 'settings.tools.status.waiting', tone: 'neutral' });
});

test('missing label is client-aware', () => {
  assert.deepEqual(clientStatusTag('claude', 'missing'), { key: 'settings.tools.status.missing', tone: 'muted' });
  assert.deepEqual(clientStatusTag('codex', 'missing'), { key: 'settings.tools.status.missing', tone: 'muted' });
  assert.deepEqual(clientStatusTag('cursor', 'missing'), { key: 'settings.tools.status.signIn', tone: 'setup' });
  assert.deepEqual(clientStatusTag('antigravity', 'missing'), { key: 'settings.tools.status.openApp', tone: 'setup' });
});

test('missing mapping is case-insensitive on client id', () => {
  assert.deepEqual(clientStatusTag('Cursor', 'missing'), { key: 'settings.tools.status.signIn', tone: 'setup' });
});

test('unknown or absent status yields no tag', () => {
  assert.equal(clientStatusTag('claude', undefined), null);
  assert.equal(clientStatusTag('claude', 'disabled'), null);
  assert.equal(clientStatusTag('claude', ''), null);
});

test('stale source rows show local capture time, names and per-source progress in every language', () => {
  const { staleSourceText } = require('../../src/electron/renderer/clientStatusPresentation');
  const { MESSAGES, translate } = require('../../src/electron/renderer/i18n');
  const lastSuccessAt = '2026-12-28T08:15:00Z';
  for (const [locale, dictionary] of Object.entries(MESSAGES)) {
    const t = (key, params) => translate(locale, key, params);
    for (const key of ['status.staleSource', 'status.lastCapture', 'status.noCapture', 'status.catchingUp']) {
      assert.ok(dictionary[key], locale + ' ' + key);
    }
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
