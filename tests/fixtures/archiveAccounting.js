'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { collectUsageOnce } = require('../../src/shared/collector');
const { readDailyHistoryArchive } = require('../../src/shared/dailyHistoryArchive');
const { normalizePeriod } = require('../../src/shared/usage');
const { captureArchivedClientUsage, pruneArchivedClientUsage } = require('../../src/shared/usage/clientUsageArchive');
const { createSessionUsageArchiveStore } = require('../../src/shared/usage/sessionUsageArchiveStore');
const { createUsageTransform } = require('../../src/shared/usage/usageTransform');

const TODAY = '2026-03-31';
const PERIODS = ['today', 'month', 'allTime'];

function row(sessionId, input, extra = {}) {
  return {
    date: TODAY, client: 'claude', sessionId, model: 'sonnet', projectId: 'app', projectLabel: 'App',
    input, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0, messages: 1, ...extra
  };
}

// Feed the same dated observations to both scanner interfaces. Only the
// window reports carry identities. Expected totals live in the tests.
function graph(rows) {
  const days = new Map();
  for (const { date, client, model, input, output, cacheRead, cacheWrite, reasoning,
    cost, messages, unpricedTokens, activeTimeMs = 0 } of rows) {
    const day = days.get(date) || { date, clients: [], activeTimeMs: 0 };
    day.activeTimeMs += activeTimeMs;
    day.clients.push({
      client, modelId: model, tokens: { input, output, cacheRead, cacheWrite, reasoning },
      cost, messages, unpricedTokens
    });
    days.set(date, day);
  }
  return { contributions: [...days.values()] };
}

function createArchiveFixture(t, clients = 'claude') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-accounting-'));
  const historyOptions = { path: path.join(dir, 'history.json') };
  let settings = { clients, projectsEnabled: true };
  let store, transform, last, tick = 0;
  function restart() {
    store?.close();
    settings = JSON.parse(JSON.stringify(settings));
    store = createSessionUsageArchiveStore({
      databasePath: path.join(dir, 'sessions.sqlite'), path: path.join(dir, 'legacy.json')
    });
    transform = createUsageTransform({ store, getSettings: () => settings });
  }
  t.after(() => {
    store?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  restart();

  function track(next) {
    const active = next.split(',');
    const removed = settings.clients.split(',').filter(id => !active.includes(id));
    const kept = pruneArchivedClientUsage(settings.archivedClientUsage, active);
    settings.archivedClientUsage = removed.length
      ? captureArchivedClientUsage(kept, last, removed, new Date(last.updatedAt))
      : kept;
    settings.clients = next;
  }

  async function scan(source, { today = TODAY, pricingRevision = 'v1', missingDay, zero } = {}) {
    const now = new Date(today + 'T12:00:00'); // Local calendar, including across DST.
    now.setSeconds(tick++);
    const rowsFor = csv => source.filter(entry => csv.split(',').includes(entry.client));
    const summary = await collectUsageOnce({
      ...settings, deviceId: 'archive-fixture', now, osInfo: {}, allTimeSince: '2025-01-01',
      homeDir: dir, sessionMetadataDeps: { homeDir: dir }, env: { TOKEN_MONITOR_SHARED_DIR: dir },
      wslScanEnabled: false, limitsEnabled: false, nativeRangesEnabled: true, dailySessionSyncEnabled: true,
      includeHistory: true, dailyHistoryArchiveEnabled: true, dailyHistoryArchiveOptions: historyOptions,
      pricingRevision,
      runTokscale: async () => assert.fail('expected a windowed scan'),
      runTokscaleWindows: async ({ windows, clients }) => {
        const rows = rowsFor(clients);
        return Object.fromEntries(windows
          .filter(({ name }) => name !== 'd' + missingDay)
          .map(({ name, since, until }) => [name, {
            entries: rows.filter(({ date }) => date >= since && (!until || date <= until))
          }]));
      },
      runGraph: async ({ clients }) => graph(rowsFor(clients))
    });
    // Scanner extraction skips all-zero rows. A confirmed zero reaches
    // the archive as a normalized observation with an explicit identity.
    if (zero) {
      const key = zero.client + ':' + zero.sessionId;
      for (const name of PERIODS) {
        const session = { client: zero.client, sessionId: zero.sessionId, totalTokens: 0, costUsd: 0 };
        summary[name].sessions[key] = normalizePeriod({ sessions: { [key]: session } }).sessions[key];
      }
    }
    last = transform.transform(summary);
    return last;
  }

  return {
    scan, restart, track,
    sessions: () => store.snapshot({ strict: true }).sessions,
    history() {
      const archive = readDailyHistoryArchive(historyOptions);
      return archive.calendars?.[archive.activeCalendar] || archive;
    }
  };
}

module.exports = { createArchiveFixture, row, TODAY, PERIODS };
