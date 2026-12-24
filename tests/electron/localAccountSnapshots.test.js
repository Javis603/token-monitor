// @ts-check
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const presentation = require('../../src/electron/renderer/limits/providerPresentation');
const { createLocalAccountSnapshotsStore } = require('../../src/electron/limits/localAccountSnapshots');

/** @param {import('node:test').TestContext} t */
function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-local-snapshots-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function antigravityRow({
  accountKey = 'agy-a',
  accountEmail = 'a@example.com',
  accountLabel = 'Pro',
  source = 'cli',
  sourceDetail = '',
  sourceDeviceId = 'dev-1',
  status = 'ok',
  stale = false,
  updatedAt = '2026-12-24T00:00:00.000Z',
  windows = [
    {
      label: 'Gemini 5-hour',
      kind: 'session',
      usedPercent: 40,
      remainingPercent: 60,
      resetsAt: '2026-12-24T03:00:00.000Z',
      showMeter: true
    },
    {
      label: 'Gemini Weekly',
      kind: 'weekly',
      usedPercent: 25,
      remainingPercent: 75,
      resetsAt: '2026-12-30T00:00:00.000Z',
      showMeter: true
    }
  ],
  resetCredits = null
} = {}) {
  return {
    provider: 'antigravity',
    accountKey,
    accountEmail,
    accountLabel,
    source,
    sourceDetail,
    sourceDeviceId,
    status,
    stale,
    updatedAt,
    windows,
    resetCredits
  };
}

const enabledCliSettings = {
  limitsEnabled: true,
  limitProviders: 'antigravity',
  antigravityQuotaSource: 'cli',
  antigravityRememberSignedOutAccounts: true
};

test('providerPresentation evaluates remembered status, freshness, boundary, and earliest future reset', () => {
  const base = {
    provider: 'antigravity',
    status: 'ok',
    stale: false,
    rememberedLocal: true,
    rememberedAt: '2026-12-24T01:00:00.000Z',
    updatedAt: '2026-12-24T00:50:00.000Z',
    windows: [
      { label: 'Gemini 5-hour', kind: 'session', usedPercent: 30, remainingPercent: 70, resetsAt: '2026-12-24T04:00:00.000Z' },
      { label: 'Gemini Weekly', kind: 'weekly', usedPercent: 20, remainingPercent: 80, resetsAt: '2026-12-29T00:00:00.000Z' }
    ]
  };
  assert.equal(presentation.isRememberedLocalAccount(base), true);
  assert.equal(presentation.isRememberedLocalAccount({ provider: 'antigravity', status: 'ok' }), false);
  assert.deepEqual(presentation.limitProviderStatusLabel(base), { label: 'Signed out · Cached', tone: 'muted' });
  assert.deepEqual(
    presentation.limitProviderFreshness(base, { nowMs: Date.parse('2026-12-24T01:10:00.000Z') }),
    { text: 'Last seen 10m ago', age: '10m ago', tone: 'cached' }
  );
  assert.deepEqual(
    presentation.limitProviderFreshness({ ...base, rememberedAt: '', updatedAt: '' }, { nowMs: Date.parse('2026-12-24T01:10:00.000Z') }),
    { text: 'Signed out · Cached', age: '', tone: 'cached' }
  );
  assert.equal(
    presentation.limitBoundaryText({ unverifiedReset: true }),
    'Reset passed · Ready (unverified)'
  );
  assert.equal(
    presentation.limitBoundaryText({ unverifiedReset: true }, { unverifiedResetText: 'Custom ready' }),
    'Custom ready'
  );
  assert.equal(
    presentation.nextRememberedResetBoundaryMs([
      { rememberedLocal: false, windows: [{ resetsAt: '2026-12-24T02:00:00.000Z' }] },
      {
        rememberedLocal: true,
        windows: [
          { resetsAt: '2026-12-24T00:30:00.000Z' },
          { resetsAt: '2026-12-24T04:00:00.000Z' },
          { resetsAt: '2026-12-29T00:00:00.000Z' }
        ]
      }
    ], Date.parse('2026-12-24T01:00:00.000Z')),
    Date.parse('2026-12-24T04:00:00.000Z')
  );
  assert.equal(
    presentation.nextRememberedResetBoundaryMs([base], Date.parse('2026-12-30T00:00:00.000Z')),
    null
  );
});

test('persists across store reload, preserves live countdown, and flips to unverified reset once elapsed', (t) => {
  const dir = makeTempDir(t);
  const filePath = path.join(dir, 'nested', 'local-account-snapshots.json');
  let nowMs = Date.parse('2026-12-24T00:00:00.000Z');
  const store1 = createLocalAccountSnapshotsStore({ filePath, now: () => nowMs });
  const changed = store1.recordLiveLimits({ providers: [antigravityRow()] }, enabledCliSettings);
  assert.equal(changed, true);

  // Simulate full process shutdown + reboot 1h later (5h still active).
  nowMs = Date.parse('2026-12-24T01:00:00.000Z');
  const store2 = createLocalAccountSnapshotsStore({ filePath, now: () => nowMs });
  const liveStats = { limits: { providers: [] } };
  const projectedBeforeReset = store2.projectStats(liveStats, enabledCliSettings, { localDeviceId: 'dev-1', nowMs });
  assert.equal(projectedBeforeReset.limits.providers.length, 1);
  const rowBefore = projectedBeforeReset.limits.providers[0];
  assert.equal(rowBefore.rememberedLocal, true);
  assert.equal(rowBefore.accountKey, 'agy-a');
  assert.equal(rowBefore.windows[0].usedPercent, 40);
  assert.equal(rowBefore.windows[0].remainingPercent, 60);
  assert.equal(rowBefore.windows[0].unverifiedReset, undefined);

  // Advance past 5h reset, still before weekly reset.
  nowMs = Date.parse('2026-12-24T03:00:00.000Z');
  const projectedAfter5h = store2.projectStats(liveStats, enabledCliSettings, { localDeviceId: 'dev-1', nowMs });
  const sessionAfter = projectedAfter5h.limits.providers[0].windows[0];
  assert.equal(sessionAfter.usedPercent, 0);
  assert.equal(sessionAfter.remainingPercent, 100);
  assert.equal(sessionAfter.unverifiedReset, true);
  assert.equal(sessionAfter.resetPassed, true);
  assert.equal(sessionAfter.lastObservedUsedPercent, 40);
  assert.equal(sessionAfter.lastObservedRemainingPercent, 60);
  assert.equal(projectedAfter5h.limits.providers[0].windows[1].unverifiedReset, undefined);
});

test('weekly-blocked 5-hour guard keeps 5h blocked until sibling weekly reset passes', (t) => {
  const dir = makeTempDir(t);
  const filePath = path.join(dir, 'local-account-snapshots.json');
  const store = createLocalAccountSnapshotsStore({ filePath, now: () => Date.parse('2026-12-24T00:00:00.000Z') });
  store.recordLiveLimits({
    providers: [
      antigravityRow({
        windows: [
          {
            label: 'Gemini 5-hour',
            kind: 'session',
            usedPercent: 80,
            remainingPercent: 20,
            resetsAt: '2026-12-24T02:00:00.000Z',
            showMeter: true
          },
          {
            label: 'Gemini Weekly',
            kind: 'weekly',
            usedPercent: 100,
            remainingPercent: 0,
            resetsAt: '2026-12-28T00:00:00.000Z',
            showMeter: true
          }
        ]
      })
    ]
  }, enabledCliSettings);

  // Past 5h reset, weekly still exhausted in the future -> 5h stays blocked on weekly reset.
  const mid = store.projectStats(
    { limits: { providers: [] } },
    enabledCliSettings,
    { localDeviceId: 'dev-1', nowMs: Date.parse('2026-12-24T05:00:00.000Z') }
  );
  const midSession = mid.limits.providers[0].windows[0];
  assert.equal(midSession.usedPercent, 100);
  assert.equal(midSession.remainingPercent, 0);
  assert.equal(midSession.resetsAt, '2026-12-28T00:00:00.000Z');
  assert.equal(midSession.unverifiedReset, false);
  assert.equal(midSession.weeklyBlocked, true);
  assert.equal(midSession.resetDescription, '');

  // Once weekly reset passes too, both flip to unverifiedReset.
  const after = store.projectStats(
    { limits: { providers: [] } },
    enabledCliSettings,
    { localDeviceId: 'dev-1', nowMs: Date.parse('2026-12-28T00:00:00.000Z') }
  );
  for (const w of after.limits.providers[0].windows) {
    assert.equal(w.usedPercent, 0);
    assert.equal(w.remainingPercent, 100);
    assert.equal(w.unverifiedReset, true);
    assert.equal(w.resetPassed, true);
  }
});

test('supports A -> B -> A auto-switch and tags only local active rows', (t) => {
  const dir = makeTempDir(t);
  const filePath = path.join(dir, 'local-account-snapshots.json');
  let nowMs = Date.parse('2026-12-24T00:00:00.000Z');
  const store = createLocalAccountSnapshotsStore({ filePath, now: () => nowMs });

  store.recordLiveLimits({ providers: [antigravityRow({ accountKey: 'agy-a', accountEmail: 'a@example.com' })] }, enabledCliSettings);

  nowMs += 120_000;
  const rowB = antigravityRow({ accountKey: 'agy-b', accountEmail: 'b@example.com', sourceDeviceId: 'dev-1' });
  store.recordLiveLimits({ providers: [rowB] }, enabledCliSettings);
  const remoteA = antigravityRow({ accountKey: 'agy-c', accountEmail: 'c@example.com', sourceDeviceId: 'remote-dev' });
  const viewB = store.projectStats({ limits: { providers: [rowB, remoteA] } }, enabledCliSettings, { localDeviceId: 'dev-1', nowMs });
  assert.equal(viewB.limits.providers.find((/** @type {any} */ r) => r.accountKey === 'agy-b')?.localActive, true);
  assert.equal(viewB.limits.providers.find((/** @type {any} */ r) => r.accountKey === 'agy-c')?.localActive, undefined);
  assert.equal(viewB.limits.providers.find((/** @type {any} */ r) => r.accountKey === 'agy-a')?.rememberedLocal, true);

  // Switch back to A -> A is live, B is parked.
  nowMs += 120_000;
  const rowA2 = antigravityRow({ accountKey: 'agy-a', accountEmail: 'a@example.com', sourceDeviceId: 'dev-1' });
  store.recordLiveLimits({ providers: [rowA2] }, enabledCliSettings);
  const viewA = store.projectStats({ limits: { providers: [rowA2] } }, enabledCliSettings, { localDeviceId: 'dev-1', nowMs });
  assert.equal(viewA.limits.providers.find((/** @type {any} */ r) => r.accountKey === 'agy-a')?.rememberedLocal, undefined);
  assert.equal(viewA.limits.providers.find((/** @type {any} */ r) => r.accountKey === 'agy-a')?.localActive, true);
  assert.equal(viewA.limits.providers.find((/** @type {any} */ r) => r.accountKey === 'agy-b')?.rememberedLocal, true);
  assert.deepEqual(store.list('antigravity', enabledCliSettings).map((a) => [a.accountKey, a.active]), [
    ['agy-a', true],
    ['agy-b', false]
  ]);
});

test('deduplicates OAuth row in auto mode and suppresses remembered rows in oauth-only mode', (t) => {
  const dir = makeTempDir(t);
  const filePath = path.join(dir, 'local-account-snapshots.json');
  const store = createLocalAccountSnapshotsStore({ filePath, now: () => Date.parse('2026-12-24T00:00:00.000Z') });
  store.recordLiveLimits({ providers: [antigravityRow({ accountKey: 'agy-a', source: 'cli' })] }, enabledCliSettings);

  const autoSettings = { ...enabledCliSettings, antigravityQuotaSource: 'auto' };
  const oauthLive = antigravityRow({ accountKey: 'agy-a', source: 'oauth' });
  const autoView = store.projectStats({ limits: { providers: [oauthLive] } }, autoSettings, { localDeviceId: 'dev-1' });
  assert.equal(autoView.limits.providers.length, 1);
  assert.equal(autoView.limits.providers[0].source, 'oauth');
  assert.equal(autoView.limits.providers[0].rememberedLocal, undefined);

  const oauthOnly = { ...enabledCliSettings, antigravityQuotaSource: 'oauth' };
  const input = { limits: { providers: [] } };
  assert.strictEqual(store.projectStats(input, oauthOnly, { localDeviceId: 'dev-1' }), input);
  assert.deepEqual(store.list('antigravity', oauthOnly), []);
  assert.equal(store.nextResetBoundaryMs(oauthOnly), null);
});

test('drops empty anonymous placeholder after reboot when remembered accounts exist', (t) => {
  const dir = makeTempDir(t);
  const filePath = path.join(dir, 'local-account-snapshots.json');
  const store = createLocalAccountSnapshotsStore({ filePath, now: () => Date.parse('2026-12-24T00:00:00.000Z') });
  store.recordLiveLimits({ providers: [antigravityRow({ accountKey: 'agy-a' })] }, enabledCliSettings);

  const placeholder = { provider: 'antigravity', status: 'notConfigured', windows: [] };
  const other = { provider: 'codex', status: 'ok', windows: [] };
  const projected = store.projectStats(
    { limits: { providers: [placeholder, other] } },
    enabledCliSettings,
    { localDeviceId: 'dev-1' }
  );
  assert.equal(projected.limits.providers.some((/** @type {any} */ r) => r.status === 'notConfigured'), false);
  assert.equal(projected.limits.providers.filter((/** @type {any} */ r) => r.provider === 'antigravity').length, 1);
  assert.equal(projected.limits.providers[0].rememberedLocal, true);
  assert.equal(projected.limits.providers[1].provider, 'codex');
});

test('forget removes entry durably and bumps revision', (t) => {
  const dir = makeTempDir(t);
  const filePath = path.join(dir, 'local-account-snapshots.json');
  const store = createLocalAccountSnapshotsStore({ filePath, now: () => Date.parse('2026-12-24T00:00:00.000Z') });
  store.recordLiveLimits({ providers: [antigravityRow({ accountKey: 'agy-a' })] }, enabledCliSettings);
  const revBefore = store.getRevision();

  const result = store.forget('antigravity', 'agy-a');
  assert.equal(result.ok, true);
  assert.equal(result.removed, true);
  assert.deepEqual(result.accounts, []);
  assert.ok(store.getRevision() > revBefore);

  const reloaded = createLocalAccountSnapshotsStore({ filePath });
  assert.deepEqual(reloaded.list('antigravity', enabledCliSettings), []);
});

test('coalesces writes within 60s and evicts oldest non-active entry past maxAccounts', (t) => {
  const dir = makeTempDir(t);
  const filePath = path.join(dir, 'local-account-snapshots.json');
  let nowMs = Date.parse('2026-12-24T00:00:00.000Z');
  const store = createLocalAccountSnapshotsStore({ filePath, now: () => nowMs });
  const row = antigravityRow({ accountKey: 'agy-0', accountEmail: 'u0@example.com' });
  assert.equal(store.recordLiveLimits({ providers: [row] }, enabledCliSettings), true);
  const rev1 = store.getRevision();

  nowMs += 30_000;
  assert.equal(store.recordLiveLimits({ providers: [row] }, enabledCliSettings), false);
  assert.equal(store.getRevision(), rev1);

  nowMs += 30_000;
  assert.equal(store.recordLiveLimits({ providers: [row] }, enabledCliSettings), true);
  assert.ok(store.getRevision() > rev1);

  for (let i = 1; i <= 21; i++) {
    nowMs += 60_000;
    store.recordLiveLimits({
      providers: [antigravityRow({ accountKey: `agy-${i}`, accountEmail: `u${i}@example.com` })]
    }, enabledCliSettings);
  }
  const remaining = store.list('antigravity', enabledCliSettings);
  assert.equal(remaining.length, 21);
  assert.equal(remaining.some((entry) => entry.accountKey === 'agy-0'), false);
  assert.equal(remaining[0].accountKey, 'agy-21');
  assert.equal(remaining[0].active, true);
});

test('fails closed on corrupt JSON and refuses symlink paths', (t) => {
  const dir = makeTempDir(t);
  const corruptPath = path.join(dir, 'corrupt.json');
  fs.writeFileSync(corruptPath, '{not json');
  const corruptStore = createLocalAccountSnapshotsStore({ filePath: corruptPath });
  assert.deepEqual(corruptStore.list('antigravity', enabledCliSettings), []);

  const targetPath = path.join(dir, 'target.json');
  const linkPath = path.join(dir, 'link.json');
  fs.writeFileSync(targetPath, '{"version":1}');
  let symlinkCreated = true;
  try {
    fs.symlinkSync(targetPath, linkPath);
  } catch {
    symlinkCreated = false;
  }
  if (symlinkCreated) {
    const linkStore = createLocalAccountSnapshotsStore({ filePath: linkPath });
    assert.equal(linkStore.recordLiveLimits({ providers: [antigravityRow()] }, enabledCliSettings), false);
    assert.equal(fs.readFileSync(targetPath, 'utf8'), '{"version":1}');
  }
});

test('never persists extra secret-like fields from provider rows', (t) => {
  const dir = makeTempDir(t);
  const filePath = path.join(dir, 'local-account-snapshots.json');
  const store = createLocalAccountSnapshotsStore({ filePath });
  const row = {
    ...antigravityRow(),
    accessToken: 'secret-token',
    refreshToken: 'secret-refresh',
    cookie: 'secret-cookie'
  };
  store.recordLiveLimits({ providers: [row] }, enabledCliSettings);
  const raw = fs.readFileSync(filePath, 'utf8');
  assert.doesNotMatch(raw, /secret-token|secret-refresh|secret-cookie/);
});

test('evaluateRememberedWindow is idempotent and preserves lastObserved percentages', () => {
  const { evaluateRememberedWindow } = require('../../src/electron/renderer/limits/providerPresentation');
  const past = '2026-12-23T00:00:00.000Z';
  const nowMs = Date.parse('2026-12-24T00:00:00.000Z');
  const first = evaluateRememberedWindow(
    { kind: 'session', label: 'Gemini 5-hour', usedPercent: 70, remainingPercent: 30, resetsAt: past },
    [],
    nowMs
  );
  const second = evaluateRememberedWindow(first, [first], nowMs);
  assert.equal(second.unverifiedReset, true);
  assert.equal(second.usedPercent, 0);
  assert.equal(second.remainingPercent, 100);
  assert.equal(second.lastObservedUsedPercent, 70);
  assert.equal(second.lastObservedRemainingPercent, 30);
});

test('coalesces identical multi-row live writes within 60s without flapping activeAccountKey', (t) => {
  const dir = makeTempDir(t);
  const filePath = path.join(dir, 'local-account-snapshots.json');
  let nowMs = Date.parse('2026-12-24T00:00:00.000Z');
  const store = createLocalAccountSnapshotsStore({ filePath, now: () => nowMs });
  const rowA = antigravityRow({ accountKey: 'agy-a', accountEmail: 'a@example.com', source: 'cli' });
  const rowB = antigravityRow({ accountKey: 'agy-b', accountEmail: 'b@example.com', source: 'rpc' });

  assert.equal(store.recordLiveLimits({ providers: [rowA, rowB] }, enabledCliSettings), true);
  const rev1 = store.getRevision();
  assert.equal(store.list('antigravity', enabledCliSettings).find((e) => e.active)?.accountKey, 'agy-b');

  nowMs += 30_000;
  assert.equal(store.recordLiveLimits({ providers: [rowA, rowB] }, enabledCliSettings), false);
  assert.equal(store.getRevision(), rev1);
});

test('recordLiveLimits rejects foreign sourceDeviceId rows and main.js avoids aggregate fallback', (t) => {
  const dir = makeTempDir(t);
  const filePath = path.join(dir, 'local-account-snapshots.json');
  const store = createLocalAccountSnapshotsStore({ filePath, now: () => Date.parse('2026-12-24T00:00:00.000Z') });
  const localSettings = { ...enabledCliSettings, deviceId: 'dev-local' };

  // Foreign row rejected via explicit localDeviceId or settings.deviceId.
  const remoteRow = antigravityRow({ accountKey: 'agy-remote', accountEmail: 'remote@example.com', sourceDeviceId: 'dev-remote' });
  assert.equal(store.recordLiveLimits({ providers: [remoteRow] }, localSettings, { localDeviceId: 'dev-local' }), false);
  assert.equal(store.recordLiveLimits({ providers: [remoteRow] }, localSettings), false);
  assert.deepEqual(store.list('antigravity', localSettings), []);

  // Matching device and device-less local rows accepted.
  const localRow = antigravityRow({ accountKey: 'agy-local', accountEmail: 'local@example.com', sourceDeviceId: 'dev-local' });
  const unsetRow = antigravityRow({ accountKey: 'agy-unset', accountEmail: 'unset@example.com', sourceDeviceId: '' });
  assert.equal(store.recordLiveLimits({ providers: [remoteRow, localRow, unsetRow] }, localSettings, { localDeviceId: 'dev-local' }), true);
  assert.deepEqual(
    store.list('antigravity', localSettings).map((entry) => entry.accountKey).sort(),
    ['agy-local', 'agy-unset']
  );

  // main.js must never fall back to aggregate latestStats?.limits when seeding snapshots.
  const mainSource = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
  assert.doesNotMatch(mainSource, /recordLiveLimits\([^)]*latestStats\?\.limits/);
});

test('projectStats replaces retained unavailable local CLI/RPC rows with reset-evaluated remembered row', (t) => {
  const dir = makeTempDir(t);
  const filePath = path.join(dir, 'local-account-snapshots.json');
  const store = createLocalAccountSnapshotsStore({ filePath, now: () => Date.parse('2026-12-24T00:00:00.000Z') });
  const cliRow = antigravityRow({ accountKey: 'agy-cli', accountEmail: 'cli@example.com', source: 'cli', sourceDeviceId: 'dev-1' });
  const rpcRow = antigravityRow({ accountKey: 'agy-rpc', accountEmail: 'rpc@example.com', source: 'rpc', sourceDeviceId: 'dev-1' });
  store.recordLiveLimits({ providers: [cliRow, rpcRow] }, enabledCliSettings, { localDeviceId: 'dev-1' });

  const afterResetMs = Date.parse('2026-12-24T03:00:00.000Z');
  const retainedCli = { ...cliRow, status: 'unavailable' };
  const retainedCliDup = { ...cliRow, status: 'unavailable' };
  const retainedRpc = { ...rpcRow, status: 'unavailable' };
  const remoteUnavailable = antigravityRow({ accountKey: 'agy-cli', accountEmail: 'cli@example.com', source: 'cli', sourceDeviceId: 'dev-remote', status: 'unavailable' });
  const oauthUnavailable = antigravityRow({ accountKey: 'agy-cli', accountEmail: 'cli@example.com', source: 'oauth', sourceDeviceId: 'dev-1', status: 'unavailable' });

  const projected = store.projectStats(
    { limits: { providers: [retainedCli, retainedCliDup, retainedRpc, remoteUnavailable, oauthUnavailable] } },
    enabledCliSettings,
    { localDeviceId: 'dev-1', nowMs: afterResetMs }
  );

  const agyCliRemembered = projected.limits.providers.filter((/** @type {any} */ r) => r.accountKey === 'agy-cli' && r.rememberedLocal);
  const agyRpcRemembered = projected.limits.providers.filter((/** @type {any} */ r) => r.accountKey === 'agy-rpc' && r.rememberedLocal);
  assert.equal(agyCliRemembered.length, 1);
  assert.equal(agyRpcRemembered.length, 1);
  assert.equal(agyCliRemembered[0].windows[0].unverifiedReset, true);
  assert.equal(agyRpcRemembered[0].windows[0].unverifiedReset, true);
  assert.equal(projected.limits.providers.some((/** @type {any} */ r) => r.sourceDeviceId === 'dev-remote' && r.status === 'unavailable' && !r.rememberedLocal), true);
  assert.equal(projected.limits.providers.some((/** @type {any} */ r) => r.source === 'oauth' && r.status === 'unavailable' && !r.rememberedLocal), true);

  // When a live ok OAuth or remote row exists for the same accountKey, drop the retained unavailable local row.
  const oauthLive = antigravityRow({ accountKey: 'agy-cli', accountEmail: 'cli@example.com', source: 'oauth', sourceDeviceId: 'dev-1', status: 'ok' });
  const deduped = store.projectStats(
    { limits: { providers: [retainedCli, oauthLive] } },
    enabledCliSettings,
    { localDeviceId: 'dev-1', nowMs: afterResetMs }
  );
  assert.equal(deduped.limits.providers.filter((/** @type {any} */ r) => r.accountKey === 'agy-cli').length, 1);
  assert.equal(deduped.limits.providers[0].source, 'oauth');
  assert.equal(deduped.limits.providers[0].rememberedLocal, undefined);
});

test('untimed weekly-blocked 5-hour session follows sibling weekly reset and preserves unrelated untimed windows', () => {
  const { evaluateRememberedWindow } = require('../../src/electron/renderer/limits/providerPresentation');
  const note = 'You have hit your weekly limit, the 5-hour limit does not currently apply.';
  const weeklyReset = '2026-12-28T00:00:00.000Z';
  const untimedBlocked = {
    label: 'Gemini 5-hour',
    kind: 'session',
    usedPercent: null,
    remainingPercent: null,
    resetsAt: null,
    showMeter: false,
    resetDescription: note
  };
  const weeklyExhausted = {
    label: 'Gemini Weekly',
    kind: 'weekly',
    usedPercent: 100,
    remainingPercent: 0,
    resetsAt: weeklyReset,
    showMeter: true
  };

  // Before weekly reset: stays blocked with weekly's resetsAt and cleared note.
  const beforeMs = Date.parse('2026-12-24T05:00:00.000Z');
  const blockedBefore = evaluateRememberedWindow(untimedBlocked, [untimedBlocked, weeklyExhausted], beforeMs);
  assert.equal(blockedBefore.showMeter, true);
  assert.equal(blockedBefore.usedPercent, 100);
  assert.equal(blockedBefore.remainingPercent, 0);
  assert.equal(blockedBefore.resetsAt, weeklyReset);
  assert.equal(blockedBefore.resetDescription, '');
  assert.equal(blockedBefore.unverifiedReset, false);
  assert.equal(blockedBefore.weeklyBlocked, true);

  // After weekly reset: transitions directly from raw untimed window to unverifiedReset ready.
  const afterMs = Date.parse('2026-12-28T00:00:00.000Z');
  const clearedAfter = evaluateRememberedWindow(untimedBlocked, [untimedBlocked, weeklyExhausted], afterMs);
  assert.equal(clearedAfter.showMeter, true);
  assert.equal(clearedAfter.usedPercent, 0);
  assert.equal(clearedAfter.remainingPercent, 100);
  assert.equal(clearedAfter.resetsAt, weeklyReset);
  assert.equal(clearedAfter.resetDescription, '');
  assert.equal(clearedAfter.unverifiedReset, true);
  assert.equal(clearedAfter.resetPassed, true);
  assert.equal(clearedAfter.lastObservedUsedPercent, 100);
  assert.equal(clearedAfter.lastObservedRemainingPercent, 0);

  // Re-evaluating the before-reset projected window after the weekly reset transitions cleanly too.
  const transitioned = evaluateRememberedWindow(blockedBefore, [blockedBefore, weeklyExhausted], afterMs);
  assert.equal(transitioned.unverifiedReset, true);
  assert.equal(transitioned.usedPercent, 0);
  assert.equal(transitioned.remainingPercent, 100);
  assert.equal(transitioned.lastObservedUsedPercent, 100);
  assert.equal(transitioned.lastObservedRemainingPercent, 0);

  // Unrelated untimed window stays untouched.
  const unrelated = {
    label: 'Gemini 5-hour',
    kind: 'session',
    usedPercent: null,
    remainingPercent: null,
    resetsAt: null,
    showMeter: false,
    resetDescription: 'Custom note'
  };
  assert.strictEqual(evaluateRememberedWindow(unrelated, [unrelated, weeklyExhausted], afterMs), unrelated);
});
