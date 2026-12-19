// @ts-check
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { clientGradient, projectBreakdownIncomplete, projectRowsForPeriod } = require('../../src/electron/renderer/projectRows');
const { projectModelAliasStats } = require('../../src/electron/modelAliasPresentation');

test('projectBreakdownIncomplete only flags the all-time project breakdown', () => {
  const stats = { projectsIncomplete: true };
  assert.equal(projectBreakdownIncomplete(stats, 'allTime'), true);
  assert.equal(projectBreakdownIncomplete(stats, 'today'), false);
  assert.equal(projectBreakdownIncomplete(stats, 'month'), false);
  assert.equal(projectBreakdownIncomplete({ projectsIncomplete: false }, 'allTime'), false);
});

test('projectBreakdownIncomplete flags bounded synchronized periods', () => {
  const stats = { periodProjectsOmitted: { month: 12 } };
  assert.equal(projectBreakdownIncomplete(stats, 'today'), false);
  assert.equal(projectBreakdownIncomplete(stats, 'month'), true);
  assert.equal(projectBreakdownIncomplete(stats, 'allTime'), false);
});

test('projectRowsForPeriod merges sessions by workspace and sorts by token usage', () => {
  const rows = projectRowsForPeriod({ sessions: {
    a: { client: 'codex', projectId: 'sha256:a', projectLabel: 'client-a', totalTokens: 100, costUsd: 2, models: { gpt: 100 } },
    b: { client: 'claude', projectId: 'sha256:a', projectLabel: 'client-a', totalTokens: 50, costUsd: 1, models: { claude: 50 } },
    c: { client: 'claude', projectId: 'sha256:b', projectLabel: 'client-b', totalTokens: 500, costUsd: 0.5 },
    d: { client: 'claude', totalTokens: 999, costUsd: 99 }
  } }, { clientLabels: { claude: 'Claude Code', codex: 'Codex' }, clientColors: { codex: '#00aabb', claude: '#cc7755' } });
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => row.name), ['client-b', 'client-a']);
  const merged = rows[1];
  assert.deepEqual({ key: merged.key, name: merged.name, value: merged.value, cost: merged.cost, detail: merged.detail }, { key: 'client-a', name: 'client-a', value: 150, cost: 3, detail: '' });
  assert.deepEqual(merged.accordionRows, [
    { key: 'codex', name: 'Codex', value: 100, percent: 100 / 150 * 100, color: '#00aabb' },
    { key: 'claude', name: 'Claude Code', value: 50, percent: 50 / 150 * 100, color: '#cc7755' }
  ]);
  assert.match(merged.barBackground, /^linear-gradient\(90deg, /);
  assert.match(merged.barBackground, /#00aabb/);
  assert.match(merged.barBackground, /#cc7755/);
});

test('project rollups rank by tokens including unpriced and native usage in both share modes', () => {
  const period = { projects: {
    expensive: { label: 'Expensive', tokens: 100, costUsd: 10 },
    cheap: { label: 'Cheap', tokens: 500, costUsd: 1 },
    unpriced: { label: 'Unpriced', tokens: 1000, costUsd: 0, unpricedTokens: 1000 },
    beta: { label: 'Beta', tokens: 100, costUsd: 10 },
    alpha: { label: 'Alpha', tokens: 100, costUsd: 10 }
  } };
  for (const shareBy of ['tool', 'model']) {
    const rows = projectRowsForPeriod(period, {
      shareBy,
      nativeProjects: { cheap: { label: 'Cheap', tokens: 600, clients: { reasonix: 600 } } }
    });
    assert.deepEqual(rows.map(({ name, value, cost }) => ({ name, value, cost })), [
      { name: 'Cheap', value: 1100, cost: 1 },
      { name: 'Unpriced', value: 1000, cost: 0 },
      { name: 'Alpha', value: 100, cost: 10 },
      { name: 'Beta', value: 100, cost: 10 },
      { name: 'Expensive', value: 100, cost: 10 }
    ]);
  }
});

test('projectRowsForPeriod prefers the bounded project rollup', () => {
  const rows = projectRowsForPeriod({
    projects: {
      'token monitor': {
        label: 'Token Monitor',
        tokens: 300,
        costUsd: 2.5,
        clients: { codex: 200, claude: 100 }
      }
    },
    sessions: {
      ignored: { client: 'codex', projectLabel: 'Ignored', totalTokens: 999, costUsd: 99 }
    }
  }, { clientLabels: { codex: 'Codex', claude: 'Claude Code' } });

  assert.equal(rows.length, 1);
  assert.deepEqual(
    { key: rows[0].key, name: rows[0].name, value: rows[0].value, cost: rows[0].cost },
    { key: 'token monitor', name: 'Token Monitor', value: 300, cost: 2.5 }
  );
  assert.deepEqual(rows[0].accordionRows.map(({ key, value }) => ({ key, value })), [
    { key: 'codex', value: 200 },
    { key: 'claude', value: 100 }
  ]);
});

test('project rows default to tool share and can show alias-aware model share with an unknown remainder', () => {
  const period = {
    projects: {
      app: {
        label: 'App',
        tokens: 200,
        costUsd: 1.25,
        clients: { codex: 150, claude: 50 },
        models: { 'vendor/gpt-5': 70, 'gpt-5': 50, 'claude-sonnet': 40 }
      }
    }
  };
  const tools = projectRowsForPeriod(period, { clientLabels: { codex: 'Codex', claude: 'Claude Code' } });
  assert.equal(tools[0].value, 200);
  assert.deepEqual(tools[0].accordionRows.map(({ key, value }) => ({ key, value })), [
    { key: 'codex', value: 150 },
    { key: 'claude', value: 50 }
  ]);

  const aliasedStats = projectModelAliasStats({ periods: { today: period } }, { 'vendor/gpt-5': 'gpt-5' });
  const models = projectRowsForPeriod(aliasedStats.periods.today, {
    shareBy: 'model',
    modelColor: (/** @type {string} */ model) => model === 'gpt-5' ? '#111111' : '#eeeeee',
    unknownModelLabel: 'Unknown model'
  });
  assert.equal(models[0].value, 200);
  assert.equal(models[0].cost, 1.25);
  assert.deepEqual(models[0].accordionRows.map(({ key, name, value }) => ({ key, name, value })), [
    { key: 'gpt-5', name: 'gpt-5', value: 120 },
    { key: 'claude-sonnet', name: 'claude-sonnet', value: 40 },
    { key: 'unknown', name: 'Unknown model', value: 40 }
  ]);
  assert.equal(models[0].accordionRows.reduce((sum, row) => sum + row.value, 0), models[0].value);
  assert.match(models[0].barBackground, /#111111/);
  assert.match(models[0].barBackground, /#eeeeee/);
  assert.match(models[0].barBackground, /var\(--muted\)/);
});

test('project model share caps malformed attribution at the project total', () => {
  const [row] = projectRowsForPeriod({
    projects: { app: { label: 'App', tokens: 50, models: { alpha: 40, beta: 40 } } }
  }, { shareBy: 'model', unknownModelLabel: 'Unknown model' });
  assert.equal(row.value, 50);
  assert.deepEqual(row.accordionRows.map(({ key, value }) => ({ key, value })), [
    { key: 'alpha', value: 40 },
    { key: 'beta', value: 10 }
  ]);
  assert.equal(row.accordionRows.reduce((sum, entry) => sum + entry.value, 0), 50);
});

test('project model share does not infer missing model data from partial session details', () => {
  for (const models of [undefined, { 'gpt-5': 0 }]) {
    /** @type {Record<string, any>} */
    const project = { label: 'App', tokens: 100, clients: { codex: 100 } };
    if (models !== undefined) project.models = models;
    const [row] = projectRowsForPeriod({
      projects: { app: project },
      sessions: {
        partial: {
          client: 'codex',
          projectLabel: 'App',
          totalTokens: 100,
          models: { 'gpt-5': 100 }
        }
      }
    }, { shareBy: 'model', unknownModelLabel: 'Unknown model' });

    assert.equal(row.value, 100);
    assert.deepEqual(row.accordionRows.map(({ key, name, value }) => ({ key, name, value })), [
      { key: 'unknown', name: 'Unknown model', value: 100 }
    ]);
  }
});

test('project model share leaves incomplete session-derived project usage unattributed', () => {
  const [row] = projectRowsForPeriod({
    sessions: {
      partial: {
        client: 'codex',
        projectLabel: 'App',
        totalTokens: 100,
        models: { 'gpt-5': 100 }
      }
    }
  }, {
    shareBy: 'model',
    allowSessionModelAttribution: false,
    unknownModelLabel: 'Unknown model'
  });

  assert.equal(row.value, 100);
  assert.deepEqual(row.accordionRows.map(({ key, name, value }) => ({ key, name, value })), [
    { key: 'unknown', name: 'Unknown model', value: 100 }
  ]);
});

test('project model maps safely retain reserved keys without prototype pollution', () => {
  const period = JSON.parse('{"projects":{"app":{"label":"App","tokens":9,"models":{"__proto__":4,"constructor":3,"prototype":2}}}}');
  const [row] = projectRowsForPeriod(period, { shareBy: 'model' });

  assert.equal(Object.getPrototypeOf(row.modelTokens), null);
  assert.deepEqual(row.accordionRows.map(({ key, value }) => ({ key, value })), [
    { key: '__proto__', value: 4 },
    { key: 'constructor', value: 3 },
    { key: 'prototype', value: 2 }
  ]);
  assert.equal(/** @type {any} */ ({}).polluted, undefined);
});

test('projectRowsForPeriod does not create Reasonix project rows from nativeSessions', () => {
  const rows = projectRowsForPeriod({
    projects: {
      'token monitor': { label: 'Token Monitor', tokens: 300, costUsd: 2.5, clients: { codex: 300 } }
    }
  }, {
    nativeProjects: {},
    nativeSessions: {
      'reasonix:project-session': {
        native: true,
        client: 'reasonix',
        projectId: 'sha256:token-monitor',
        projectLabel: 'Token Monitor',
        totalTokens: 140
      }
    },
    clientLabels: { codex: 'Codex', reasonix: 'Reasonix' },
    clientColors: { codex: '#00aabb', reasonix: '#4d6bfe' }
  });

  assert.equal(rows.length, 1);
  assert.equal(rows[0].value, 300);
  assert.equal(rows[0].cost, 2.5);
  assert.deepEqual(rows[0].accordionRows.map(({ key, value }) => ({ key, value })), [
    { key: 'codex', value: 300 }
  ]);
});

test('projectRowsForPeriod merges noncanonical rollup keys with the same identity', () => {
  const rows = projectRowsForPeriod({
    projects: {
      'legacy-cafe': { label: 'Café', tokens: 100, costUsd: 1, clients: { codex: 100 } },
      'legacy-cafe-uppercase': { label: 'CAFÉ', tokens: 50, costUsd: 0.5, clients: { codex: 25, claude: 25 } }
    }
  }, { clientLabels: { codex: 'Codex', claude: 'Claude Code' } });

  assert.equal(rows.length, 1);
  assert.deepEqual(
    { key: rows[0].key, name: rows[0].name, value: rows[0].value, cost: rows[0].cost },
    { key: 'café', name: 'CAFÉ', value: 150, cost: 1.5 }
  );
  assert.deepEqual(rows[0].accordionRows.map(({ key, value }) => ({ key, value })), [
    { key: 'codex', value: 125 },
    { key: 'claude', value: 25 }
  ]);
});

test('clientGradient softly blends tool-share boundaries while preserving endpoints', () => {
  const gradient = clientGradient({ codex: 75, claude: 25 }, (client) => client === 'codex' ? '#111111' : '#eeeeee');
  assert.equal(gradient, 'linear-gradient(90deg, #111111 0%, #111111 73.50%, #eeeeee 76.50%, #eeeeee 100%)');
  assert.equal(clientGradient({ codex: 10 }, () => '#123456'), '#123456');
  assert.equal(clientGradient({ unknown: 10 }, () => undefined, '#abcdef'), '#abcdef');
});

test('projectRowsForPeriod safely aggregates client ids inherited by Object.prototype', () => {
  const rows = projectRowsForPeriod({ sessions: {
    a: { client: 'constructor', projectId: 'sha256:a', projectLabel: 'client-a', totalTokens: 10, costUsd: 1 }
  } }, { clientColors: { constructor: '#123456' } });
  assert.equal(rows[0].accordionRows[0].value, 10);
});

test('projectRowsForPeriod labels unknown inherited client ids that tie with a known client', () => {
  const rows = projectRowsForPeriod({ sessions: {
    a: { client: 'codex', projectLabel: 'repo', totalTokens: 10 },
    b: { client: 'constructor', projectLabel: 'repo', totalTokens: 10 }
  } }, { clientLabels: { codex: 'Codex' } });
  assert.deepEqual(rows[0].accordionRows.map(row => row.name), ['Codex', 'constructor']);
});

test('projectRowsForPeriod folds client aliases into one share when asked', () => {
  const clientKey = (/** @type {string} */ client) => (client === 'antigravity-cli' ? 'antigravity' : client);
  const colors = { antigravity: '#4285f4', claude: '#d97757' };
  const fromSessions = projectRowsForPeriod({ sessions: {
    a: { client: 'claude', projectLabel: 'repo', totalTokens: 30 },
    b: { client: 'antigravity', projectLabel: 'repo', totalTokens: 20 },
    c: { client: 'antigravity-cli', projectLabel: 'repo', totalTokens: 10 }
  } }, { clientKey, clientColors: colors });
  const fromRollup = projectRowsForPeriod({ projects: {
    repo: { label: 'repo', tokens: 60, clients: { claude: 30, antigravity: 20, 'antigravity-cli': 10 } }
  } }, { clientKey, clientColors: colors });
  for (const [row] of [fromSessions, fromRollup]) {
    assert.deepEqual(row.clients, ['antigravity', 'claude']);
    assert.deepEqual(row.accordionRows.map(share => [share.key, share.value, share.color]), [
      ['antigravity', 30, '#4285f4'], ['claude', 30, '#d97757']
    ]);
  }
});

test('projectRowsForPeriod labels unattributed tool usage', () => {
  const rows = projectRowsForPeriod({ sessions: {
    a: { projectId: 'sha256:a', projectLabel: 'client-a', totalTokens: 10, costUsd: 1 }
  } }, { unknownClientLabel: 'Unknown tool' });
  assert.deepEqual(rows[0].accordionRows, [
    { key: 'unknown', name: 'Unknown tool', value: 10, percent: 100, color: '#73bdf5' }
  ]);
});


test('project missing-price counts stay finite and bounded for rollups and session fallback', () => {
  for (const missing of [Infinity, NaN, 'bad', -10, 500, '50']) {
    const expected = missing === 500 ? 100 : missing === '50' ? 50 : 0;
    for (const period of [
      { projects: { fixture: { label: 'Fixture', tokens: 100, unpricedTokens: missing } } },
      { sessions: { fixture: { client: 'codex', projectLabel: 'Fixture', totalTokens: 100, unpricedTokens: missing } } }
    ]) {
      const [row] = projectRowsForPeriod(period);
      assert.equal(row.unpricedTokens || 0, expected);
    }
  }
});

test('paged projects supplement inline projects only for the matching Hub revision', async () => {
  const { createPagedProjectReader } = require('../../src/electron/renderer/projectRows');
  const { projectModelAliasStats } = require('../../src/electron/modelAliasPresentation');
  const local = { label: 'Example', tokens: 12, costUsd: 1, clients: { codex: 12 }, models: { 'x/Llama.3': 5, 'y/Llama.3': 7 } };
  const remote = { label: 'Example', tokens: 6, costUsd: 2, clients: { claude: 6 }, models: { 'llama-3': 6 } };
  const stats = projectModelAliasStats({
    snapshot: { id: 1, source: 7 },
    allTimeProjectRevisions: { remote: 'revision' },
    projectsIncomplete: true,
    periods: { allTime: { totalTokens: 18, projects: { example: local } } },
    devices: [
      { deviceId: 'local', periods: { allTime: { projects: { example: local } } } },
      { deviceId: 'remote', allTimeProjectsOmitted: true, periods: { allTime: {} } }
    ]
  }, {}, { grouping: 'duplicates' });
  assert.deepEqual({ ...stats.periods.allTime.projects.example.models }, { 'Llama.3': 12 });
  let reads = 0;
  let rendered;
  const repaint = new Promise(resolve => { rendered = resolve; });
  const attach = createPagedProjectReader(async snapshot => {
    reads++;
    assert.equal(snapshot.source, 7);
    return { example: remote };
  }, rendered);
  assert.equal(attach(stats, {}), stats);
  await repaint;
  const result = attach(stats, {});
  const project = result.periods.allTime.projects.example;
  assert.equal(project.tokens, 18);
  assert.equal(project.costUsd, 3);
  assert.deepEqual({ ...project.models }, { 'llama-3': 18 });
  assert.equal(result.devices[1].periods.allTime.projects.example.models['llama-3'], 6);
  assert.equal(result.projectsIncomplete, false);
  assert.equal(reads, 1);
  const revoked = { ...stats, allTimeProjectRevisions: {} };
  assert.equal(attach(revoked, {}), revoked);
  assert.equal(revoked.periods.allTime.projects.example.tokens, 12);
});


test('an unavailable device leaves verified project rows visible and the total incomplete', async () => {
  const { createPagedProjectReader } = require('../../src/electron/renderer/projectRows');
  const source = {
    snapshot: { id: 1, source: 1 },
    allTimeProjectRevisions: { a: 'rev-a', b: 'rev-b' },
    periods: { allTime: { projects: {} } },
    devices: ['a', 'b'].map(deviceId => ({ deviceId, allTimeProjectsOmitted: true }))
  };
  let finish;
  const ready = new Promise(resolve => { finish = resolve; });
  /** @type {string[]} */
  const reads = [];
  const attach = createPagedProjectReader(async (_, id) => {
    reads.push(id);
    return id === 'a' ? { sample: { label: 'Sample', tokens: 7 } } : new Promise(() => {});
  }, finish);
  attach(source, {});
  await ready;
  const display = attach(source, {});
  assert.equal(display.devices[0].periods.allTime.projects.sample.tokens, 7);
  assert.equal(display.devices[1].allTimeProjectsOmitted, true);
  assert.equal(display.projectsIncomplete, true);
  const changed = attach({ ...source, allTimeProjectRevisions: { a: 'rev-a', b: 'new-rev-b' } }, {});
  assert.equal(changed.devices[0].periods.allTime.projects.sample.tokens, 7);
  assert.equal(changed.projectsIncomplete, true);
  await Promise.resolve();
  assert.deepEqual(reads, ['a', 'b', 'b']);
});


test('attaching a page applies chained explicit model aliases only once with grouping off', async () => {
  const { createPagedProjectReader } = require('../../src/electron/renderer/projectRows');
  const { projectModelAliasStats } = require('../../src/electron/modelAliasPresentation');
  const settings = { modelAliases: { a: 'b', b: 'c' }, modelAliasGrouping: 'off' };
  const inline = { label: 'Sample', tokens: 12, models: { a: 12 } };
  const stats = projectModelAliasStats({
    snapshot: { id: 1, source: 1 },
    allTimeProjectRevisions: { remote: 'rev' },
    periods: { allTime: { projects: { sample: inline } } },
    devices: [{ deviceId: 'remote', allTimeProjectsOmitted: true }]
  }, settings.modelAliases, { grouping: settings.modelAliasGrouping });
  assert.deepEqual({ ...stats.periods.allTime.projects.sample.models }, { b: 12 });
  let finish;
  const ready = new Promise(resolve => { finish = resolve; });
  const attach = createPagedProjectReader(async () => ({ sample: { label: 'Sample', tokens: 6, models: { a: 6 } } }), finish);
  attach(stats, settings);
  await ready;
  assert.deepEqual({ ...attach(stats, settings).periods.allTime.projects.sample.models }, { b: 18 });
});

test('paged project reads resume after the longer retry without an unrelated repaint', async t => {
  const { createPagedProjectReader } = require('../../src/electron/renderer/projectRows');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const stats = {
    snapshot: { id: 1, source: 1 },
    allTimeProjectRevisions: { remote: 'rev' },
    periods: { allTime: { projects: {} } },
    devices: [{ deviceId: 'remote', allTimeProjectsOmitted: true }]
  };
  let reads = 0;
  const attach = createPagedProjectReader(async () => {
    reads++;
    return reads === 4 ? { sample: { label: 'Sample', tokens: 7 } } : null;
  }, () => attach(stats, {}));
  const flush = () => new Promise(resolve => setImmediate(resolve));
  attach(stats, {});
  await flush();
  for (const interval of [2000, 2000, 30_000]) {
    t.mock.timers.tick(interval);
    await flush();
  }
  assert.equal(reads, 4);
  assert.equal(attach(stats, {}).periods.allTime.projects.sample.tokens, 7);
});

test('projectRowsForPeriod supports sorting by tokens or recent activity and pins stay first', () => {
  const period = {
    projects: {
      heavy: { label: 'Heavy', tokens: 900, costUsd: 5, clients: { codex: 900 } },
      mid: { label: 'Mid', tokens: 400, costUsd: 2, clients: { claude: 400 } },
      light: { label: 'Light', tokens: 100, costUsd: 1, clients: { codex: 100 } }
    },
    sessions: {
      'codex:heavy': { client: 'codex', projectLabel: 'Heavy', totalTokens: 900, lastUsedAt: '2026-11-20T08:00:00Z' },
      'claude:mid': { client: 'claude', projectLabel: 'Mid', totalTokens: 400, lastUsedAt: '2026-11-22T08:00:00Z' },
      'codex:light': { client: 'codex', projectLabel: 'Light', totalTokens: 100, lastUsedAt: '2026-11-24T08:00:00Z' }
    }
  };

  // Unpinned default matches existing token-descending order.
  assert.deepEqual(projectRowsForPeriod(period).map(row => row.key), ['heavy', 'mid', 'light']);
  assert.deepEqual(projectRowsForPeriod(period, { sortBy: 'tokens' }).map(row => row.key), ['heavy', 'mid', 'light']);
  assert.deepEqual(projectRowsForPeriod(period, { sortBy: 'recent' }).map(row => row.key), ['light', 'mid', 'heavy']);

  // Pinning keeps pinned projects at the top across sort-mode switches.
  assert.deepEqual(
    projectRowsForPeriod(period, { sortBy: 'tokens', pinnedKeys: ['light'] }).map(row => row.key),
    ['light', 'heavy', 'mid']
  );
  assert.deepEqual(
    projectRowsForPeriod(period, { sortBy: 'recent', pinnedKeys: ['heavy'] }).map(row => row.key),
    ['heavy', 'light', 'mid']
  );
  assert.deepEqual(
    projectRowsForPeriod(period, { sortBy: 'tokens', pinnedKeys: ['mid', 'light'] }).map(row => row.key),
    ['mid', 'light', 'heavy']
  );
  assert.deepEqual(
    projectRowsForPeriod(period, { sortBy: 'recent', pinnedKeys: ['mid', 'light'] }).map(row => row.key),
    ['light', 'mid', 'heavy']
  );
});

test('projectRowsForPeriod updates existing project recency from nativeSessions without creating rows', () => {
  const period = {
    projects: {
      alpha: { label: 'Alpha', tokens: 500, clients: { codex: 500 } },
      beta: { label: 'Beta', tokens: 300, clients: { claude: 300 } }
    },
    sessions: {
      'codex:alpha': { client: 'codex', projectLabel: 'Alpha', totalTokens: 500, lastUsedAt: '2026-11-20T08:00:00Z' },
      'claude:beta': { client: 'claude', projectLabel: 'Beta', totalTokens: 300, lastUsedAt: '2026-11-21T08:00:00Z' }
    }
  };
  const rows = projectRowsForPeriod(period, {
    sortBy: 'recent',
    nativeSessions: {
      'reasonix:alpha': { client: 'reasonix', projectLabel: 'Alpha', totalTokens: 50, lastUsedAt: '2026-11-25T08:00:00Z' },
      'reasonix:only': { client: 'reasonix', projectLabel: 'OnlyNative', totalTokens: 999, lastUsedAt: '2026-11-26T08:00:00Z' }
    }
  });
  assert.deepEqual(rows.map(row => row.key), ['alpha', 'beta']);
});

test('projectRowsForPeriod keeps token order for recent sort when fallbackToTokensOnMissingRecency sees untimestamped rollups', () => {
  const period = {
    projects: {
      heavyOld: { label: 'HeavyOld', tokens: 900, clients: { codex: 900 } },
      midOld: { label: 'MidOld', tokens: 400, clients: { codex: 400 } },
      lightMonth: { label: 'LightMonth', tokens: 100, clients: { claude: 100 } }
    },
    sessions: {
      'claude:light': { client: 'claude', projectLabel: 'LightMonth', totalTokens: 100, lastUsedAt: '2026-12-14T08:00:00Z' }
    }
  };
  assert.deepEqual(
    projectRowsForPeriod(period, { sortBy: 'recent', fallbackToTokensOnMissingRecency: true }).map(row => row.key),
    ['heavyold', 'midold', 'lightmonth']
  );
});

test('projectRowsForPeriod preserves tokens -> cost -> name tie order in Most tokens mode', () => {
  const period = {
    projects: {
      newerCheap: { label: 'NewerCheap', tokens: 500, costUsd: 1, clients: { codex: 500 } },
      olderExpensive: { label: 'OlderExpensive', tokens: 500, costUsd: 4, clients: { claude: 500 } }
    },
    sessions: {
      'codex:new': { client: 'codex', projectLabel: 'NewerCheap', totalTokens: 500, lastUsedAt: '2026-12-14T10:00:00Z' },
      'claude:old': { client: 'claude', projectLabel: 'OlderExpensive', totalTokens: 500, lastUsedAt: '2026-12-14T08:00:00Z' }
    }
  };
  assert.deepEqual(projectRowsForPeriod(period, { sortBy: 'tokens' }).map(row => row.key), ['olderexpensive', 'newercheap']);
  assert.deepEqual(projectRowsForPeriod(period, { sortBy: 'recent' }).map(row => row.key), ['newercheap', 'olderexpensive']);
});
