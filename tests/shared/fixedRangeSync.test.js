'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  admitFixedRangePage,
  encodeFixedRangeSnapshot,
  decodeFixedRangePeriod
} = require('../../src/shared/fixedRangeSync');
const { fixedRangeUploadPages, fixedRangeDeltaPages } = require('../../src/shared/fixedRangeClient');
const { normalizePeriod, stripSessionTextFromPeriod } = require('../../src/shared/usage');

function scan(projectsEnabled = true) {
  const sessions = Object.fromEntries(Array.from({ length: 8 }, (_, index) => [
    `claude:s${index}`, {
      sessionId: `s${index}`, client: 'claude', totalTokens: 10,
      title: '測試會話', preview: 'private preview', projectId: 'workspace', projectLabel: '工作區'
    }
  ]));
  return {
    projectsEnabled,
    nativeRangeWindows: { last7: { start: '2026-11-19', end: '2026-11-25' } },
    nativeRanges: { last7: { totalTokens: 80, sessions, clients: { claude: 80 } } }
  };
}

test('fixed range totals and details round-trip beyond a single upload page', () => {
  const { ranges, pages } = encodeFixedRangeSnapshot(scan(), { maxPageBytes: 1600 });
  assert.ok(pages.length > 1);
  assert.ok(pages.every(page => Buffer.byteLength(JSON.stringify(page)) <= 1600));
  assert.equal(ranges.last7.totals.totalTokens, 80);
  assert.equal(ranges.last7.sessions, 8);
  assert.equal(ranges.last7.projects, 1);
  assert.equal(ranges.last7.totals.sessions, undefined);
  const period = decodeFixedRangePeriod(ranges, pages, 'last7');
  assert.equal(period.totalTokens, 80);
  assert.equal(period.sessions['claude:s0'].title, '');
  assert.equal(period.sessions['claude:s0'].preview, undefined);
  assert.equal(Object.values(period.projects)[0].tokens, 80);
  assert.equal(decodeFixedRangePeriod(ranges, pages.slice(1), 'last7'), null);
  assert.equal(decodeFixedRangePeriod(ranges, [...pages, pages[0]], 'last7'), null);
});

test('fixed range detail honors title and project settings', () => {
  const { ranges, pages } = encodeFixedRangeSnapshot(scan(false), {
    maxPageBytes: 1600, preserveSessionTitles: true
  });
  const period = decodeFixedRangePeriod(ranges, pages, 'last7');
  assert.equal(period.sessions['claude:s0'].title, '測試會話');
  assert.equal(period.sessions['claude:s0'].projectLabel, '');
  assert.deepEqual(period.projects, {});
});

test('a reader can fetch only the selected range pages', () => {
  const record = scan();
  record.nativeRangeWindows.last30 = { start: '2026-10-27', end: '2026-11-25' };
  record.nativeRanges.last30 = record.nativeRanges.last7;
  const { ranges, pages } = encodeFixedRangeSnapshot(record, { maxPageBytes: 1600 });
  const { firstPage, pageCount } = ranges.last30;
  assert.equal(firstPage, ranges.last7.pageCount);
  const selected = pages.slice(firstPage, firstPage + pageCount);
  assert.equal(decodeFixedRangePeriod(ranges, selected, 'last30').totalTokens, 80);
  assert.equal(decodeFixedRangePeriod(ranges, selected, 'last7'), null);
});

test('encodeFixedRangeSnapshot cache reuses unchanged normalized days and invalidates on mutation or policy change', () => {
  const mkDay = (day, tokens, extra = {}) => normalizePeriod({
    totalTokens: tokens + 10,
    costUsd: 0.05,
    clients: { claude: tokens + 10 },
    models: { 'claude-sonnet-4': tokens + 10 },
    sessions: {
      [`claude:${day}`]: {
        client: 'claude',
        sessionId: day,
        totalTokens: tokens,
        costUsd: 0.05,
        title: `Title ${day}`,
        projectId: 'workspace',
        projectLabel: 'Workspace',
        models: { 'claude-sonnet-4': tokens },
        ...extra
      },
      [`claude:${day}-stable`]: {
        client: 'claude',
        sessionId: `${day}-stable`,
        totalTokens: 10,
        costUsd: 0,
        title: `Stable ${day}`,
        projectId: 'workspace',
        projectLabel: 'Workspace',
        models: { 'claude-sonnet-4': 10 }
      }
    }
  });
  const record = {
    updatedAt: '2026-11-25T10:00:00.000Z',
    projectsEnabled: true,
    dailySessionPeriods: {
      '2026-11-24': mkDay('2026-11-24', 10),
      '2026-11-25': mkDay('2026-11-25', 20)
    }
  };
  const cache = new Map();
  const first = [...fixedRangeUploadPages(record, { syncSessionTitles: false, encodeCache: cache })];
  assert.equal(cache.size, 2);

  // Changing only today reuses yesterday's exact encoded page array reference
  // so delta encoding skips diffing yesterday's rows altogether.
  const nextRecord = {
    ...record,
    updatedAt: '2026-11-25T10:01:00.000Z',
    dailySessionPeriods: {
      '2026-11-24': mkDay('2026-11-24', 10),
      '2026-11-25': mkDay('2026-11-25', 25)
    }
  };
  const second = [...fixedRangeUploadPages(nextRecord, { syncSessionTitles: false, encodeCache: cache })];
  assert.equal(second[0].rows, first[0].rows);
  assert.notEqual(second[1].rows, first[1].rows);
  const deltas = fixedRangeDeltaPages(first, second);
  assert.deepEqual(deltas[0].delta.upsert, []);
  assert.deepEqual(deltas[0].delta.remove, []);
  assert.equal(deltas[1].delta.upsert.some(row => row[2] === 'claude:2026-11-25' && row[3].totalTokens === 25), true);

  // In-place mutation of a caller-owned period must never produce a stale cache hit.
  nextRecord.dailySessionPeriods['2026-11-24'].totalTokens = 99;
  nextRecord.dailySessionPeriods['2026-11-24'].sessions['claude:2026-11-24'].totalTokens = 99;
  const mutated = encodeFixedRangeSnapshot(nextRecord, { maxPageBytes: 512 * 1024, preserveSessionTitles: false, cache });
  assert.equal(mutated.ranges['2026-11-24'].totals.totalTokens, 99);
  assert.equal(decodeFixedRangePeriod(mutated.ranges, [mutated.pages[0]], '2026-11-24').sessions['claude:2026-11-24'].totalTokens, 99);

  // Policy toggles (titles / projects) invalidate cached entries cleanly.
  const titled = encodeFixedRangeSnapshot(nextRecord, { maxPageBytes: 512 * 1024, preserveSessionTitles: true, cache });
  assert.equal(decodeFixedRangePeriod(titled.ranges, [titled.pages[0]], '2026-11-24').sessions['claude:2026-11-24'].title, 'Title 2026-11-24');

  const noProjects = encodeFixedRangeSnapshot({ ...nextRecord, projectsEnabled: false }, {
    maxPageBytes: 512 * 1024, preserveSessionTitles: true, cache
  });
  assert.equal(noProjects.ranges['2026-11-24'].projects, 0);
  assert.equal(decodeFixedRangePeriod(noProjects.ranges, [noProjects.pages[0]], '2026-11-24').sessions['claude:2026-11-24'].projectLabel, '');

  // Day rollover prunes dropped keys so the cache stays bounded.
  const rolled = encodeFixedRangeSnapshot({
    ...nextRecord,
    dailySessionPeriods: { '2026-11-25': mkDay('2026-11-25', 25) }
  }, { maxPageBytes: 512 * 1024, preserveSessionTitles: true, cache });
  assert.deepEqual(Object.keys(rolled.ranges), ['2026-11-25']);
  assert.equal(cache.size, 1);
});

test('admitFixedRangePage single-row admission matches full normalizePeriod semantics', () => {
  const rawRows = [
    ['2026-11-25', 'sessions', 'codex:s1', {
      client: 'codex',
      sessionId: 's1',
      totalTokens: 120,
      inputTokens: 80,
      outputTokens: 40,
      costUsd: 0.02,
      title: 'Visible title',
      preview: 'private preview',
      projectId: 'proj-1',
      projectLabel: 'Project One',
      turnEnded: true,
      waitingForInput: false,
      reasoningEffort: 'high',
      latestModel: 'gpt-5',
      models: { 'gpt-5': 120 },
      modelCosts: { 'gpt-5': 0.02 },
      archived: true
    }],
    ['2026-11-25', 'projects', 'project one', {
      label: 'Project One',
      tokens: 120,
      costUsd: 0.02,
      clients: { codex: 120 },
      models: { 'gpt-5': 120 }
    }]
  ];
  for (const preserveSessionTitles of [false, true]) {
    for (const projectsEnabled of [false, true]) {
      const input = projectsEnabled ? rawRows : [rawRows[0]];
      const admitted = admitFixedRangePage(input, { preserveSessionTitles, projectsEnabled });
      assert.ok(admitted);
      const reference = input.map(([name, kind, key, row]) => {
        const period = normalizePeriod(stripSessionTextFromPeriod({ [kind]: { [key]: row } }, {
          preserveSessionTitles
        }), { projectsEnabled });
        return [name, kind, key, period[kind][key]];
      });
      assert.deepEqual(admitted, reference);
    }
  }
  assert.equal(admitFixedRangePage([rawRows[1]], { projectsEnabled: false }), null);
  assert.equal(admitFixedRangePage([['2026-11-25', 'sessions', 'wrong:key', rawRows[0][3]]]), null);
});
