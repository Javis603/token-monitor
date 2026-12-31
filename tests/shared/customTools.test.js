'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  normalizeTool,
  normalizeTools,
  parseRows,
  scanTool,
  previewTool,
  includeCustomTools
} = require('../../src/shared/customTools');
const { collectUsageOnce } = require('../../src/shared/collector');
const { localDayKey } = require('../../src/shared/history');
const { applyPeriodDelta, emptyPeriod } = require('../../src/shared/usage');
const { usageConfigFromSettings } = require('../../src/electron/runtimeConfig');

const SAMPLE_ID = 'custom-0123456789abcdef0123456789abcdef';
const SAMPLE_ID_2 = 'custom-fedcba9876543210fedcba9876543210';
const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0ioAAAAASUVORK5CYII=';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-custom-tools-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

test('normalizeTools validates bounds, endpoints, tables, and duplicate sources', () => {
  const validClidex = normalizeTool({ id: SAMPLE_ID, name: 'Clidex', source: 'clidex', icon: TINY_PNG });
  assert.equal(validClidex.source, 'clidex');
  assert.equal(validClidex.location, '');
  assert.equal(validClidex.enabled, true);

  assert.throws(() => normalizeTool({ id: 'bad-id', name: 'X', source: 'clidex' }), /invalid-tool/);
  assert.throws(() => normalizeTool({
    id: SAMPLE_ID, name: 'Remote HTTP', source: 'api', location: 'http://example.com/usage', fields: { time: 't', total: 'n' }
  }), /invalid-url/);
  assert.throws(() => normalizeTool({
    id: SAMPLE_ID, name: 'Query URL', source: 'api', location: 'https://example.com/usage?token=secret', fields: { time: 't', total: 'n' }
  }), /invalid-url/);
  assert.throws(() => normalizeTool({
    id: SAMPLE_ID, name: 'Rel Path', source: 'file', location: 'relative/usage.jsonl', fields: { time: 't', total: 'n' }
  }), /invalid-path/);
  assert.throws(() => normalizeTool({
    id: SAMPLE_ID, name: 'Bad Table', source: 'sqlite', location: path.resolve('a.db'), table: 'usage; DROP TABLE x', fields: { time: 't', total: 'n' }
  }), /invalid-table/);
  assert.throws(() => normalizeTool({
    id: SAMPLE_ID, name: 'Missing Tokens', source: 'file', location: path.resolve('a.jsonl'), fields: { time: 't' }
  }), /missing-field/);

  assert.throws(() => normalizeTools([
    { id: SAMPLE_ID, name: 'Clidex A', source: 'clidex' },
    { id: SAMPLE_ID_2, name: 'Clidex B', source: 'clidex' }
  ], true), /duplicate-source/);

  const nonStrict = normalizeTools([
    { id: SAMPLE_ID, name: 'Clidex A', source: 'clidex' },
    { id: 'broken', name: 'Bad', source: 'clidex' }
  ], false);
  assert.equal(nonStrict.length, 1);
  assert.equal(nonStrict[0].id, SAMPLE_ID);
});

test('parseRows retains zero-token billable records and deduplicates by key (regression)', () => {
  const tool = normalizeTool({ id: SAMPLE_ID, name: 'Clidex', source: 'clidex' });
  const rows = parseRows(tool, [
    {
      occurred_at: '2026-12-30T10:00:00Z',
      model: 'claude-sonnet-4',
      tokens: 1000,
      token_breakdown: { input: 600, output: 400, cache_read: 0, cache_write: 0 },
      cost: 0.05
    },
    // Regression: Clidex can return 0-token rows that still carry a positive cost.
    {
      occurred_at: '2026-12-30T10:05:00Z',
      model: 'claude-sonnet-4',
      tokens: 0,
      token_breakdown: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
      cost: 0.014
    },
    // Truly empty row (both tokens and cost are 0) is still ignored.
    {
      occurred_at: '2026-12-30T10:06:00Z',
      model: 'claude-sonnet-4',
      tokens: 0,
      token_breakdown: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
      cost: 0
    }
  ]);

  assert.equal(rows.length, 2);
  assert.equal(rows.reduce((sum, r) => sum + r.totalTokens, 0), 1000);
  assert.ok(Math.abs(rows.reduce((sum, r) => sum + r.costUsd, 0) - 0.064) < 1e-9);

  const keyedTool = normalizeTool({
    id: SAMPLE_ID_2,
    name: 'Keyed',
    source: 'file',
    location: path.resolve('usage.jsonl'),
    fields: { time: 'ts', total: 'tokens', cost: 'cost', key: 'req_id' }
  });
  const deduped = parseRows(keyedTool, [
    { req_id: 'r1', ts: '2026-12-30T10:00:00Z', tokens: 100, cost: 0.01 },
    { req_id: 'r1', ts: '2026-12-30T10:00:00Z', tokens: 250, cost: 0.025 }
  ]);
  assert.equal(deduped.length, 1);
  assert.equal(deduped[0].totalTokens, 250);
  assert.equal(deduped[0].costUsd, 0.025);
});

test('scanTool and previewTool read JSON, JSONL directory, SQLite, and localhost API', async (t) => {
  await withTempDir(async (dir) => {
    const jsonlFile = path.join(dir, 'events.jsonl');
    fs.writeFileSync(jsonlFile, [
      JSON.stringify({ ts: '2026-12-30T08:00:00Z', model: 'gpt-5', usage: { in: 300, out: 200 }, cost: 0.02 }),
      'not-json-line-ignored',
      JSON.stringify({ ts: '2026-12-30T09:00:00Z', model: 'gpt-5', usage: { in: 0, out: 0 }, cost: 0.005 })
    ].join('\n'));
    fs.writeFileSync(path.join(dir, 'readme.txt'), 'ignored');

    const dirTool = normalizeTool({
      id: SAMPLE_ID,
      name: 'Local Logs',
      source: 'directory',
      location: dir,
      fields: { time: 'ts', model: 'model', input: 'usage.in', output: 'usage.out', cost: 'cost' }
    });
    const preview = await previewTool(dirTool);
    assert.equal(preview.ok, true);
    assert.equal(preview.count, 2);
    assert.equal(preview.tokens, 500);
    assert.ok(Math.abs(preview.cost - 0.025) < 1e-9);
    assert.equal(preview.models, 1);

    // SQLite test using node:sqlite
    const { DatabaseSync } = require('node:sqlite');
    const dbPath = path.join(dir, 'usage.sqlite');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec('CREATE TABLE usage_logs (created_at TEXT, model TEXT, total_tokens INTEGER, cost_usd REAL)');
      db.prepare('INSERT INTO usage_logs VALUES (?, ?, ?, ?)').run('2026-12-30', 'o3-mini', 750, 0.03);
    } finally {
      db.close();
    }
    const sqliteTool = normalizeTool({
      id: SAMPLE_ID_2,
      name: 'SQLite Tool',
      source: 'sqlite',
      location: dbPath,
      table: 'usage_logs',
      fields: { time: 'created_at', model: 'model', total: 'total_tokens', cost: 'cost_usd' }
    });
    const sqliteRows = await scanTool(sqliteTool);
    assert.equal(sqliteRows.length, 1);
    assert.equal(sqliteRows[0].totalTokens, 750);
    assert.equal(sqliteRows[0].costUsd, 0.03);

    // Localhost JSON API test (mocked fetch so the unit test stays hermetic and offline)
    const payload = Buffer.from(JSON.stringify({
      data: {
        items: [
          { at: '2026-12-30T11:00:00Z', model: 'gemini-2.5', tokens: 400, usd: 0.01 }
        ]
      }
    }));
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      assert.equal(url, 'http://127.0.0.1:18080/usage');
      assert.equal(init.redirect, 'error');
      assert.equal(init.credentials, 'omit');
      return {
        ok: true,
        body: (async function* () { yield payload; })()
      };
    });
    const apiTool = normalizeTool({
      id: SAMPLE_ID,
      name: 'Local API',
      source: 'api',
      location: 'http://127.0.0.1:18080/usage',
      fields: { records: 'data.items', time: 'at', model: 'model', total: 'tokens', cost: 'usd' }
    });
    const apiRows = await scanTool(apiTool);
    assert.equal(apiRows.length, 1);
    assert.equal(apiRows[0].totalTokens, 400);
    assert.equal(apiRows[0].costUsd, 0.01);
  });
});

test('collectUsageOnce merges custom tools into periods and history without double-counting on refresh', async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, 'usage.json');
    const today = localDayKey(new Date());
    fs.writeFileSync(filePath, JSON.stringify({
      records: [
        { occurred_at: `${today}T01:00:00`, model: 'custom-model', tokens: 1200, cost: 0.12 },
        { occurred_at: `${today}T02:00:00`, model: 'custom-model', tokens: 0, cost: 0.014 }
      ]
    }));

    const enabledTool = {
      id: SAMPLE_ID,
      name: 'My Tool',
      source: 'file',
      location: filePath,
      enabled: true,
      fields: { records: 'records', time: 'occurred_at', model: 'model', total: 'tokens', cost: 'cost' }
    };
    const disabledTool = {
      id: SAMPLE_ID_2,
      name: 'Disabled Tool',
      source: 'clidex',
      enabled: false
    };

    const opts = usageConfigFromSettings(
      { clients: '', customTools: [enabledTool, disabledTool], historyEnabled: true },
      { watchTriggersCollection: true }
    );
    assert.equal(opts.customTools.length, 1);
    assert.equal(opts.customTools[0].id, SAMPLE_ID);

    const cache = new Map();
    const runOnce = () => collectUsageOnce({
      ...opts,
      customToolCache: cache,
      deviceId: 'isolated-test',
      includeHistory: true,
      dailyHistoryArchiveEnabled: false,
      runTokscale: async () => ({ entries: [] }),
      runGraph: async () => ({ contributions: [] })
    });

    const first = await runOnce();
    assert.equal(first.today.totalTokens, 1200);
    assert.ok(Math.abs(first.today.costUsd - 0.134) < 1e-9);
    assert.equal(first.month.totalTokens, 1200);
    assert.equal(first.allTime.totalTokens, 1200);
    assert.equal(first.history.summary.totalTokens, 1200);
    assert.equal(first.trackedClients.includes(SAMPLE_ID), true);

    // Expire cache TTL and refresh again: totals must stay identical.
    cache.get(SAMPLE_ID).at = 0;
    const second = await runOnce();
    assert.equal(second.today.totalTokens, first.today.totalTokens);
    assert.ok(Math.abs(second.today.costUsd - first.today.costUsd) < 1e-9);
    assert.equal(second.allTime.totalTokens, first.allTime.totalTokens);
    assert.equal(second.history.summary.totalTokens, first.history.summary.totalTokens);

    // Calling includeCustomTools with no rows should be a safe no-op.
    await includeCustomTools(second, { customTools: [] });
    assert.equal(second.allTime.totalTokens, 1200);

    // Regression: valid zero-usage rows clear previous totals instead of throwing no-match.
    fs.writeFileSync(filePath, JSON.stringify({
      records: [{ occurred_at: `${today}T03:00:00`, model: 'custom-model', tokens: 0, cost: 0 }]
    }));
    cache.get(SAMPLE_ID).at = 0;
    const cleared = await runOnce();
    assert.equal(cleared.today.totalTokens, 0);
    assert.equal(cleared.allTime.totalTokens, 0);
  });
});

test('total-only custom sources preserve unclassifiedTokens and native history failure is not overwritten', async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, 'total-only.json');
    const today = localDayKey(new Date());
    fs.writeFileSync(filePath, JSON.stringify([
      { ts: `${today}T04:00:00`, model: 'my-model', total: 100, cost: 0.01 }
    ]));
    const tool = normalizeTool({
      id: SAMPLE_ID,
      name: 'Total Only',
      source: 'file',
      location: filePath,
      fields: { time: 'ts', model: 'model', total: 'total', cost: 'cost' }
    });
    const rows = await scanTool(tool);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].unclassifiedTokens, 100);

    // When native history fails (nativeHistoryFailed: true), includeCustomTools
    // must not overwrite the omitted summary.history with a custom-only history.
    const makeSummary = () => ({
      periodWindows: { today: { key: today } },
      today: { ...emptyPeriod(), totalTokens: 50, costUsd: 0.005, clients: { codex: 50 } },
      month: { ...emptyPeriod(), totalTokens: 50, costUsd: 0.005, clients: { codex: 50 } },
      allTime: { ...emptyPeriod(), totalTokens: 50, costUsd: 0.005, clients: { codex: 50 } },
      nativeRangeWindows: {},
      nativeRanges: {},
      trackedClients: ['codex']
    });
    const failedNative = makeSummary();
    let capturedOverlay = null;
    await includeCustomTools(failedNative, {
      clients: 'codex',
      customTools: [tool],
      includeHistory: true,
      historyEnabled: true,
      nativeHistoryFailed: true,
      onCustomTodayOverlay: (overlay) => { capturedOverlay = overlay; }
    });
    assert.equal(failedNative.today.totalTokens, 150);
    assert.equal(failedNative.today.unclassifiedTokens, 100);
    assert.equal(failedNative.history, undefined);
    assert.equal(capturedOverlay.totalTokens, 100);
    const nativeOnlyToday = applyPeriodDelta(failedNative.today, emptyPeriod(), capturedOverlay);
    assert.equal(nativeOnlyToday.totalTokens, 50);

    // When native history succeeds with empty data (nativeHistoryFailed: false),
    // custom-only history is still published even with built-in clients enabled.
    const emptyNative = makeSummary();
    await includeCustomTools(emptyNative, {
      clients: 'codex',
      customTools: [tool],
      includeHistory: true,
      historyEnabled: true,
      nativeHistoryFailed: false
    });
    assert.equal(emptyNative.history.summary.totalTokens, 100);

    // Fractional Unix epoch seconds (number and string) parse to the expected year, not 1970.
    const fractional = parseRows(tool, [
      { ts: 1760000000.123, model: 'm', total: 10 },
      { ts: '1760000000.456', model: 'm', total: 20 }
    ]);
    assert.equal(fractional.length, 2);
    assert.equal(fractional[0].date.slice(0, 4), '2025');
    assert.equal(fractional[1].date.slice(0, 4), '2025');
  });
});
