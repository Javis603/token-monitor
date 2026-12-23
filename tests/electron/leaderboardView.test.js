'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { connectLeaderboard, leaderboardUrl } = require('../../src/electron/leaderboard');
const { costFormatter, latestDay, noticeKey, rankLine } = require('../../src/electron/renderer/leaderboardView');
const { translate } = require('../../src/electron/renderer/i18n');

test('only https, or http on this computer, turns the leaderboard on', () => {
  assert.equal(leaderboardUrl('https://board.example/path'), 'https://board.example');
  assert.equal(leaderboardUrl('http://127.0.0.1:8787'), 'http://127.0.0.1:8787');
  for (const value of [undefined, '', 'board.example', 'http://board.example', 'file:///tmp/x']) assert.equal(leaderboardUrl(value), '');
});

function connect(t, url) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-leaderboard-'));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  let handler;
  const requests = [];
  const connection = connectLeaderboard({
    url, userData, push() {}, openExternal: async () => {},
    fetch: async (target) => { requests.push(target); throw new TypeError('fetch failed'); },
    ipcMain: { handle: (_channel, run) => { handler = run; } },
    getCredentialStore: () => ({ readLeaderboardKey: () => '', writeLeaderboardKey() {} }),
    pageText: () => ({ title: '', body: '' }), language: () => 'en', localDeviceId: () => 'laptop', loadDevices: async () => []
  });
  t.after(() => connection.stop());
  return { call: (...args) => handler({}, ...args), connection, requests };
}

test('without a service address the App makes no request and reports nothing to show', async (t) => {
  const { call, connection, requests } = connect(t, '');
  connection.usageChanged();
  assert.deepEqual(await call('status'), { ok: true, value: { available: false } });
  await call('join', {});
  assert.deepEqual(requests, []);
});

test('the renderer channel runs only listed actions and passes on a code, not the error', async (t) => {
  const { call } = connect(t, 'https://board.example');
  assert.equal((await call('status')).value.phase, 'out');
  assert.deepEqual(await call('constructor'), { ok: false, code: 'unknown' });
  assert.deepEqual(await call('preview'), { ok: false, code: 'unavailable' });
});

test('the preview adds up the newest day of the devices that count', () => {
  const device = (included, date, tokens) => ({ included, latest: { date, tools: [{ name: 'codex', tokens, cost: tokens / 10 }], models: [{ name: 'other', tokens, cost: 0 }] } });
  const day = latestDay([device(true, '2026-12-23', 5), device(true, '2026-12-23', 7), device(true, '2026-12-20', 100), device(false, '2026-12-23', 1000)]);
  assert.deepEqual(day, { date: '2026-12-23', tools: [{ name: 'codex', tokens: 12, cost: 1.2 }], models: [{ name: 'other', tokens: 12, cost: 0 }] });
  assert.equal(latestDay([device(false, '2026-12-23', 5)]), null);
});

test('each standing has one message, and every message exists', () => {
  const cases = [
    [{ phase: 'out', error: '', status: 'ok' }, ''],
    [{ phase: 'joining', error: 'unavailable', status: 'ok' }, ''],
    [{ phase: 'out', error: 'timeout', status: 'ok' }, 'leaderboard.errorTimeout'],
    [{ phase: 'out', error: 'rejected', status: 'ok' }, 'leaderboard.errorRejected'],
    [{ phase: 'signed_out', error: '', status: 'ok' }, 'leaderboard.signedOut'],
    [{ phase: 'joined', error: '', status: 'review' }, 'leaderboard.underReview'],
    [{ phase: 'joined', error: '', status: 'hidden' }, 'leaderboard.hidden'],
    [{ phase: 'joined', error: 'unavailable', status: 'ok' }, 'leaderboard.errorUnavailable']
  ];
  for (const [status, key] of cases) {
    assert.equal(noticeKey(status), key);
    if (key) assert.notEqual(translate('zh-TW', key), key);
  }
});

test('board costs keep cents only while they are small', () => {
  const format = costFormatter(require('../../src/shared/currency'), () => 'USD');
  assert.deepEqual([3171.54, 100, 64.877, 0].map(format), ['$3,172', '$100', '$64.88', '$0.00']);
});

test('the rank line puts the best rank on top and needs two points', () => {
  assert.equal(rankLine([4], 44, 16), '');
  assert.equal(rankLine([5, 1], 44, 16), 'M2,13.5C21.5,13.5 21.5,2.5 41,2.5');
  assert.match(rankLine([3, 3], 44, 16), /^M2,8C.* 41,8$/);
});
