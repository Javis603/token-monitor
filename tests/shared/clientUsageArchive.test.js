'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { CLIENT_IDENTITY_GENERATION } = require('../../src/shared/clientIdentitySplits');

let archiveApi = {};
try {
  archiveApi = require('../../src/shared/usage/clientUsageArchive');
} catch (_) {}

const {
  applyArchivedClientUsage,
  captureArchivedClientUsage,
  normalizeArchivedClientUsage,
  pruneArchivedClientUsage
} = archiveApi;

const { localDate } = require('../helpers/localTime');
const { normalizePeriod } = require('../../src/shared/usage');

function deviceRecord() {
  return {
    deviceId: 'macbook',
    today: {
      totalTokens: 150,
      costUsd: 1.5,
      clients: { hermes: 100, codex: 50 },
      clientCosts: { hermes: 1.25, codex: 0.25 },
      models: { 'claude-3-5-sonnet': 100, 'gpt-5': 50 },
      modelCosts: { 'claude-3-5-sonnet': 1.25, 'gpt-5': 0.25 },
      clientModels: { hermes: { 'claude-3-5-sonnet': 100 }, codex: { 'gpt-5': 50 } },
      clientModelCosts: { hermes: { 'claude-3-5-sonnet': 1.25 }, codex: { 'gpt-5': 0.25 } },
      sessions: {
        'hermes:h1': {
          client: 'hermes',
          sessionId: 'h1',
          totalTokens: 100,
          costUsd: 1.25,
          messageCount: 4,
          models: { 'claude-3-5-sonnet': 100 },
          modelCosts: { 'claude-3-5-sonnet': 1.25 }
        },
        'codex:c1': {
          client: 'codex',
          sessionId: 'c1',
          totalTokens: 50,
          costUsd: 0.25,
          messageCount: 2,
          models: { 'gpt-5': 50 },
          modelCosts: { 'gpt-5': 0.25 }
        }
      }
    },
    month: {
      totalTokens: 450,
      costUsd: 4.5,
      clients: { hermes: 300, codex: 150 },
      clientCosts: { hermes: 3.75, codex: 0.75 },
      models: { 'claude-3-5-sonnet': 300, 'gpt-5': 150 },
      modelCosts: { 'claude-3-5-sonnet': 3.75, 'gpt-5': 0.75 },
      clientModels: { hermes: { 'claude-3-5-sonnet': 300 }, codex: { 'gpt-5': 150 } },
      clientModelCosts: { hermes: { 'claude-3-5-sonnet': 3.75 }, codex: { 'gpt-5': 0.75 } },
      sessions: {
        'hermes:h1': {
          client: 'hermes',
          sessionId: 'h1',
          totalTokens: 300,
          costUsd: 3.75,
          messageCount: 12,
          models: { 'claude-3-5-sonnet': 300 },
          modelCosts: { 'claude-3-5-sonnet': 3.75 }
        }
      }
    },
    allTime: {
      totalTokens: 1200,
      costUsd: 12,
      clients: { hermes: 900, codex: 300 },
      clientCosts: { hermes: 11.25, codex: 0.75 },
      models: { 'claude-3-5-sonnet': 900, 'gpt-5': 300 },
      modelCosts: { 'claude-3-5-sonnet': 11.25, 'gpt-5': 0.75 },
      clientModels: { hermes: { 'claude-3-5-sonnet': 900 }, codex: { 'gpt-5': 300 } },
      clientModelCosts: { hermes: { 'claude-3-5-sonnet': 11.25 }, codex: { 'gpt-5': 0.75 } },
      sessions: {
        'hermes:h1': {
          client: 'hermes',
          sessionId: 'h1',
          totalTokens: 900,
          costUsd: 11.25,
          messageCount: 24,
          models: { 'claude-3-5-sonnet': 900 },
          modelCosts: { 'claude-3-5-sonnet': 11.25 }
        }
      }
    }
  };
}

function liveSummaryWithoutHermes() {
  return {
    deviceId: 'macbook',
    today: {
      totalTokens: 50,
      costUsd: 0.25,
      outputTokens: 30,
      capabilities: { tokenComponents: true },
      clients: { codex: 50 },
      clientCosts: { codex: 0.25 },
      clientOutputs: { codex: 30 },
      models: { 'gpt-5': 50 },
      modelCosts: { 'gpt-5': 0.25 },
      modelOutputs: { 'gpt-5': 30 },
      clientModels: { codex: { 'gpt-5': 50 } },
      clientModelCosts: { codex: { 'gpt-5': 0.25 } }
    },
    month: {
      totalTokens: 150,
      costUsd: 0.75,
      outputTokens: 90,
      capabilities: { tokenComponents: true },
      clients: { codex: 150 },
      clientCosts: { codex: 0.75 },
      clientOutputs: { codex: 90 },
      models: { 'gpt-5': 150 },
      modelCosts: { 'gpt-5': 0.75 },
      modelOutputs: { 'gpt-5': 90 },
      clientModels: { codex: { 'gpt-5': 150 } },
      clientModelCosts: { codex: { 'gpt-5': 0.75 } }
    },
    allTime: {
      totalTokens: 300,
      costUsd: 0.75,
      outputTokens: 180,
      capabilities: { tokenComponents: true },
      clients: { codex: 300 },
      clientCosts: { codex: 0.75 },
      clientOutputs: { codex: 180 },
      models: { 'gpt-5': 300 },
      modelCosts: { 'gpt-5': 0.75 },
      modelOutputs: { 'gpt-5': 180 },
      clientModels: { codex: { 'gpt-5': 300 } },
      clientModelCosts: { codex: { 'gpt-5': 0.75 } }
    }
  };
}

test('archived client usage is added back while the client remains untracked', () => {
  assert.equal(typeof captureArchivedClientUsage, 'function');
  assert.equal(typeof applyArchivedClientUsage, 'function');

  const archive = captureArchivedClientUsage({}, deviceRecord(), ['hermes'], new Date('2026-05-30T12:00:00.000Z'));
  const summary = applyArchivedClientUsage(liveSummaryWithoutHermes(), archive, {
    activeClients: 'codex',
    now: new Date('2026-05-30T13:00:00.000Z')
  });

  assert.equal(summary.today.totalTokens, 150);
  assert.equal(summary.today.clients.hermes, 100);
  assert.equal(summary.today.clientCosts.hermes, 1.25);
  assert.equal(summary.today.models['claude-3-5-sonnet'], 100);
  assert.equal(summary.today.modelCosts['claude-3-5-sonnet'], 1.25);
  assert.equal(summary.today.sessions['hermes:h1'].totalTokens, 100);
  assert.equal(summary.today.sessions['codex:c1'], undefined);
  assert.equal(summary.today.models['gpt-5'], 50);
  assert.equal(summary.month.totalTokens, 450);
  assert.equal(summary.allTime.totalTokens, 1200);
});

test('a record from before midnight archives only the windows still open at capture', () => {
  // A cold-start seed from yesterday's anchor still carries yesterday's Today.
  // The entry is dated at capture, so that window would come back as today's.
  const record = {
    ...deviceRecord(),
    periodWindows: {
      today: { key: '2026-05-29', endsAt: localDate(2026, 5, 30, 0).toISOString() },
      month: { key: '2026-05', endsAt: localDate(2026, 6, 1, 0).toISOString() }
    }
  };
  const archive = captureArchivedClientUsage({}, record, ['hermes'], localDate(2026, 5, 30, 12));
  const summary = applyArchivedClientUsage(liveSummaryWithoutHermes(), archive, {
    activeClients: 'codex',
    now: localDate(2026, 5, 30, 13)
  });
  assert.equal(summary.today.clients.hermes, undefined);
  assert.equal(summary.month.clients.hermes, 300);
  assert.equal(summary.allTime.clients.hermes, 900);
});

test('a record without its own windows is archived as it is, not by a UTC guess', () => {
  // UTC fallback would call an early-morning record east of UTC "yesterday".
  const record = { ...deviceRecord(), updatedAt: '2026-05-29T23:00:00.000Z' };
  const archive = captureArchivedClientUsage({}, record, ['hermes'], new Date('2026-05-30T12:00:00.000Z'));
  assert.equal(archive.clients.hermes.periods.today.totalTokens, 100);
});

test('archived day and month usage follow calendar boundaries', () => {
  // The day and month windows are cut at local midnight, so the three clocks
  // below are stated in local time: a `Z` noon is already the next calendar day
  // past UTC+12, which walks the capture and both reads a day forward together
  // and takes the month rollover with them.
  const archive = captureArchivedClientUsage({}, deviceRecord(), ['hermes'], localDate(2026, 5, 30, 12));

  const nextDay = applyArchivedClientUsage(liveSummaryWithoutHermes(), archive, {
    activeClients: 'codex',
    now: localDate(2026, 5, 31, 12)
  });
  assert.equal(nextDay.today.clients.hermes, undefined);
  assert.equal(nextDay.today.models['claude-3-5-sonnet'], undefined);
  assert.equal(nextDay.today.sessions?.['hermes:h1'], undefined);
  assert.equal(nextDay.month.clients.hermes, 300);
  assert.equal(nextDay.month.models['claude-3-5-sonnet'], 300);
  assert.equal(nextDay.month.sessions['hermes:h1'].totalTokens, 300);
  assert.equal(nextDay.allTime.clients.hermes, 900);
  assert.equal(nextDay.allTime.models['claude-3-5-sonnet'], 900);
  assert.equal(nextDay.allTime.sessions['hermes:h1'].totalTokens, 900);

  const nextMonth = applyArchivedClientUsage(liveSummaryWithoutHermes(), archive, {
    activeClients: 'codex',
    now: localDate(2026, 6, 1, 12)
  });
  assert.equal(nextMonth.today.clients.hermes, undefined);
  assert.equal(nextMonth.month.clients.hermes, undefined);
  assert.equal(nextMonth.month.models['claude-3-5-sonnet'], undefined);
  assert.equal(nextMonth.month.sessions?.['hermes:h1'], undefined);
  assert.equal(nextMonth.allTime.clients.hermes, 900);
  assert.equal(nextMonth.allTime.models['claude-3-5-sonnet'], 900);
});

test('archived client usage restores the cache/output breakdown from its sessions', () => {
  const record = deviceRecord();
  // Give the archived client's all-time session a real hit/write/output split.
  record.allTime.sessions['hermes:h1'].cacheReadTokens = 700;
  record.allTime.sessions['hermes:h1'].cacheWriteTokens = 110;
  record.allTime.sessions['hermes:h1'].outputTokens = 90;

  const archive = captureArchivedClientUsage({}, record, ['hermes'], new Date('2026-05-30T12:00:00.000Z'));
  const summary = applyArchivedClientUsage(liveSummaryWithoutHermes(), archive, {
    activeClients: 'codex',
    now: new Date('2026-05-30T13:00:00.000Z')
  });

  // Client-level breakdown restored so the tool row expands correctly.
  assert.equal(summary.allTime.clientCacheReads.hermes, 700);
  assert.equal(summary.allTime.clientCacheWrites.hermes, 110);
  assert.equal(summary.allTime.clientOutputs.hermes, 90);
  // Model-level breakdown restored (single-model session attributes fully) so
  // the model row expands correctly instead of showing everything as miss.
  assert.equal(summary.allTime.modelCacheReads['claude-3-5-sonnet'], 700);
  assert.equal(summary.allTime.modelCacheWrites['claude-3-5-sonnet'], 110);
  assert.equal(summary.allTime.modelOutputs['claude-3-5-sonnet'], 90);
  assert.equal(summary.allTime.capabilities.tokenComponents, true);
  assert.equal(summary.allTime.unclassifiedTokens, 0);
});

test('multi-model archived client sessions do not guess model component attribution', () => {
  const record = deviceRecord();
  record.allTime.clientModels.hermes = { alpha: 450, beta: 450 };
  record.allTime.clientModelCosts.hermes = { alpha: 5.625, beta: 5.625 };
  Object.assign(record.allTime.sessions['hermes:h1'], {
    models: { alpha: 450, beta: 450 },
    modelCosts: { alpha: 5.625, beta: 5.625 },
    cacheReadTokens: 600,
    cacheWriteTokens: 100,
    outputTokens: 100
  });

  const archive = captureArchivedClientUsage({}, record, ['hermes'], new Date('2026-05-30T12:00:00.000Z'));
  const summary = applyArchivedClientUsage(liveSummaryWithoutHermes(), archive, {
    activeClients: 'codex',
    now: new Date('2026-05-30T13:00:00.000Z')
  });

  assert.equal(summary.allTime.cacheReadTokens, 600);
  assert.equal(summary.allTime.cacheWriteTokens, 100);
  assert.equal(summary.allTime.outputTokens, 280);
  assert.equal(summary.allTime.clientCacheReads.hermes, 600);
  assert.equal(summary.allTime.clientCacheWrites.hermes, 100);
  assert.equal(summary.allTime.clientOutputs.hermes, 100);
  assert.equal(summary.allTime.modelCacheReads.alpha, undefined);
  assert.equal(summary.allTime.modelCacheReads.beta, undefined);
  assert.equal(summary.allTime.modelCacheWrites.alpha, undefined);
  assert.equal(summary.allTime.modelOutputs.beta, undefined);
  assert.equal(summary.allTime.modelUnclassifiedTokens.alpha, 450);
  assert.equal(summary.allTime.modelUnclassifiedTokens.beta, 450);
  assert.equal(summary.allTime.capabilities.tokenComponents, false);
});

test('archived client usage is ignored and pruned once the client is tracked again', () => {
  assert.equal(typeof pruneArchivedClientUsage, 'function');

  const archive = captureArchivedClientUsage({}, deviceRecord(), ['hermes'], new Date('2026-05-30T12:00:00.000Z'));
  const trackedAgain = applyArchivedClientUsage(liveSummaryWithoutHermes(), archive, {
    activeClients: 'codex,hermes',
    now: new Date('2026-05-30T13:00:00.000Z')
  });
  assert.equal(trackedAgain.today.clients.hermes, undefined);

  const pruned = pruneArchivedClientUsage(archive, 'codex,hermes');
  assert.deepEqual(pruned.clients, {});
});

test('archived Kilo Code usage migrates to the canonical Kilo client id', () => {
  const capturedAt = new Date('2026-05-30T12:00:00.000Z');
  const archive = captureArchivedClientUsage({}, deviceRecord(), ['hermes'], capturedAt);
  archive.clients.kilocode = {
    ...archive.clients.hermes,
    client: 'kilocode'
  };
  delete archive.clients.hermes;

  const normalized = normalizeArchivedClientUsage(archive);
  assert.equal(normalized.clients.kilo.client, 'kilo');
  assert.equal(normalized.clients.kilocode, undefined);

  const summary = applyArchivedClientUsage(liveSummaryWithoutHermes(), archive, {
    activeClients: 'codex',
    now: new Date('2026-05-30T13:00:00.000Z')
  });
  assert.equal(summary.allTime.clients.kilo, 900);
  assert.equal(summary.allTime.clients.kilocode, undefined);

  assert.deepEqual(pruneArchivedClientUsage(archive, 'codex,kilo').clients, {});
});

test('untracked Cursor default archive replays as cursor-auto without changing other clients', () => {
  const capturedAt = '2026-09-20T12:00:00.000Z';
  const archive = normalizeArchivedClientUsage({ clients: {
    cursor: { client: 'cursor', capturedAt, periods: { allTime: {
      totalTokens: 5, costUsd: 0.5, models: { default: 5 }, modelCosts: { default: 0.5 }
    } } },
    claude: { client: 'claude', capturedAt, periods: { allTime: {
      totalTokens: 11, costUsd: 1.1, models: { default: 11 }, modelCosts: { default: 1.1 }
    } } }
  } });
  const visible = applyArchivedClientUsage({ allTime: { sessions: {} } }, archive, {
    activeClients: '', now: new Date('2026-09-28T12:00:00.000Z')
  });

  assert.equal(visible.allTime.models['cursor-auto'], 5);
  assert.equal(visible.allTime.models.default, 11);
  assert.equal(visible.allTime.clientModels.cursor['cursor-auto'], 5);
  assert.equal(visible.allTime.clientModels.claude.default, 11);
});

// A progressive preview carries only the periods it has finished scanning, and
// the ones it omits are exactly what marks the record partial — the signal
// deviceState uses to carry clientStatus / clientHealth / wslStatus /
// periodWindows forward from the last complete record. Creating a period here to
// hold archived usage made every preview look complete, and those four fields
// disappeared from the device for the length of a full scan: the tool tags fell
// back to "waiting" and the diagnostics panel closed itself mid-refresh.
test('an archive never invents a period the scan has not reported', () => {
  const archive = captureArchivedClientUsage({}, deviceRecord(), ['hermes'], new Date('2026-05-30T12:00:00.000Z'));
  const preview = { deviceId: 'macbook', updatedAt: '2026-05-30T13:00:00.000Z', today: liveSummaryWithoutHermes().today };
  const applied = applyArchivedClientUsage(preview, archive, {
    activeClients: 'codex',
    now: new Date('2026-05-30T13:00:00.000Z')
  });
  assert.equal('month' in applied, false);
  assert.equal('allTime' in applied, false);
  // The period it does have still gets the archived usage.
  assert.equal(applied.today.clients.hermes, 100);
});

// ---------------------------------------------------------------------------
// Client identity splits (clientIdentitySplits.js).
//
// Tokscale has scanned `.omp/agent/sessions` under the `pi` client since v2.0.19
// (2026-04-06) and Token Monitor has shipped that scanner continuously since
// these archives existed, so a `pi` entry written before the split covers both
// products. Splitting them makes that unsafe in two directions, and the entry's
// own generation is what tells the two kinds apart.
//
// Times are built from the local calendar rather than a fixed UTC instant: the
// archive buckets by local day, so a literal like 2026-09-01T12:00Z is already
// the next day in UTC+14 and the `today` assertions would move under CI's
// timezone matrix.
function localNoon(year, month, day) {
  return new Date(year, month - 1, day, 12, 0, 0);
}

function localDayKey(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function session(client, id, tokens) {
  return { client, sessionId: id, totalTokens: tokens, costUsd: 0, models: { gpt: tokens }, modelCosts: {} };
}

// A pre-split entry: no clientIdentityGeneration, and one `pi` row whose sessions
// include an Oh My Pi session (id `omp1`) that the split id will later report.
function legacyMergedArchive(now) {
  const sessions = { 'pi:pi1': session('pi', 'pi1', 60), 'pi:omp1': session('pi', 'omp1', 40) };
  const period = { totalTokens: 100, costUsd: 0, models: { gpt: 100 }, modelCosts: {}, sessions };
  return {
    version: 1,
    clients: {
      pi: {
        client: 'pi',
        capturedAt: now.toISOString(),
        day: localDayKey(now),
        month: localDayKey(now).slice(0, 7),
        periods: { today: period, month: period, allTime: period }
      }
    }
  };
}

function liveSummary(now, sessionsByClient) {
  const clients = {};
  const clientCosts = {};
  const clientModels = {};
  const clientModelCosts = {};
  const models = {};
  const modelCosts = {};
  const sessions = {};
  for (const [client, entries] of Object.entries(sessionsByClient)) {
    let tokens = 0;
    let cost = 0;
    for (const [id, value] of entries) {
      const entry = session(client, id, value);
      sessions[`${client}:${id}`] = entry;
      tokens += value;
      cost += entry.costUsd;
      for (const [model, modelTokens] of Object.entries(entry.models)) {
        models[model] = (models[model] || 0) + modelTokens;
        if (!clientModels[client]) clientModels[client] = {};
        clientModels[client][model] = (clientModels[client][model] || 0) + modelTokens;
      }
      for (const [model, modelCost] of Object.entries(entry.modelCosts)) {
        modelCosts[model] = (modelCosts[model] || 0) + modelCost;
        if (!clientModelCosts[client]) clientModelCosts[client] = {};
        clientModelCosts[client][model] = (clientModelCosts[client][model] || 0) + modelCost;
      }
    }
    if (tokens > 0) clients[client] = tokens;
    if (cost > 0) clientCosts[client] = cost;
  }
  const totalTokens = Object.values(clients).reduce((sum, value) => sum + value, 0);
  const costUsd = Object.values(clientCosts).reduce((sum, value) => sum + value, 0);
  const period = { totalTokens, costUsd, clients, clientCosts, models, modelCosts, clientModels, clientModelCosts, sessions };
  return { periods: { today: period, month: { ...period }, allTime: { ...period } } };
}

// The merged snapshot already holds Oh My Pi, so replaying its live row on top
// would count that usage twice. The archived copy of the *same session* is what
// gets removed, which is what keeps this exact as live usage grows.
test('a merged Pi snapshot does not double count a live Oh My Pi session', () => {
  const now = localNoon(2026, 9, 1);
  const applied = applyArchivedClientUsage(
    liveSummary(now, { omp: [['omp1', 40]] }),
    legacyMergedArchive(now),
    { activeClients: 'omp', now }
  );
  // The live Oh My Pi session replaces the archived copy; archived Pi 60 remains.
  assert.equal(applied.periods.allTime.totalTokens, 100);
});

// The case aggregate subtraction got wrong: live usage keeps growing after the
// split, and growth must not be eaten by a frozen snapshot.
test('a merged Pi snapshot keeps Oh My Pi growth that happened after the split', () => {
  const now = localNoon(2026, 9, 1);
  const applied = applyArchivedClientUsage(
    liveSummary(now, { omp: [['omp1', 120]] }),
    legacyMergedArchive(now),
    { activeClients: 'omp', now }
  );
  // 60 archived Pi + 120 live Oh My Pi (the same session, now larger).
  assert.equal(applied.periods.allTime.totalTokens, 180);
});

test('a merged Pi snapshot keeps an Oh My Pi session created after the split', () => {
  const now = localNoon(2026, 9, 1);
  const applied = applyArchivedClientUsage(
    liveSummary(now, { omp: [['ompNEW', 120]] }),
    legacyMergedArchive(now),
    { activeClients: 'omp', now }
  );
  // Nothing overlaps, so the whole archived 100 stands beside the live 120.
  assert.equal(applied.periods.allTime.totalTokens, 220);
});

// The mirror of the growth case for the merged id itself.
test('a merged Pi snapshot keeps Pi growth that happened while it was untracked', () => {
  const now = localNoon(2026, 9, 1);
  const applied = applyArchivedClientUsage(
    liveSummary(now, { pi: [['pi1', 80]] }),
    legacyMergedArchive(now),
    { activeClients: 'pi', now }
  );
  // 40 archived Oh My Pi + 80 live Pi (same session id, grown).
  assert.equal(applied.periods.allTime.totalTokens, 120);
});

test('a merged Pi snapshot contributes nothing once both ids are live', () => {
  const now = localNoon(2026, 9, 1);
  const applied = applyArchivedClientUsage(
    liveSummary(now, { pi: [['pi1', 60]], omp: [['omp1', 40]] }),
    legacyMergedArchive(now),
    { activeClients: 'pi,omp', now }
  );
  assert.equal(applied.periods.allTime.totalTokens, 100);
});

// A snapshot this version wrote is genuinely that client, so the live split id
// must not be subtracted from it. Treating it as merged would silently remove
// usage that never contained Oh My Pi at all.
test('a genuinely Pi-only snapshot written after the split keeps its full total', () => {
  const now = localNoon(2026, 9, 1);
  const piOnly = captureArchivedClientUsage({}, {
    updatedAt: now.toISOString(),
    periods: Object.fromEntries(['today', 'month', 'allTime'].map((periodName) => [periodName, {
      clients: { pi: 100 },
      sessions: { 'pi:pi1': session('pi', 'pi1', 100) }
    }]))
  }, 'pi', now);
  assert.equal(piOnly.clients.pi.clientIdentityGeneration, CLIENT_IDENTITY_GENERATION, 'the write must be marked');
  const applied = applyArchivedClientUsage(
    liveSummary(now, { omp: [['ompX', 40]] }),
    piOnly,
    { activeClients: 'omp', now }
  );
  assert.equal(applied.periods.allTime.totalTokens, 140, 'archived Pi 100 + live Oh My Pi 40');
});

// Pruning means "the live scan owns this id now", which is not true of an entry
// holding two products: the archive is the only place the untracked one exists.
test('re-enabling Pi does not discard a pre-split merged snapshot', () => {
  const now = localNoon(2026, 9, 1);
  const pruned = pruneArchivedClientUsage(legacyMergedArchive(now), 'pi');
  assert.ok(pruned.clients.pi, 'the pre-split snapshot should survive pruning');
  // An ordinary client is still pruned exactly as before.
  const ordinary = captureArchivedClientUsage({}, {
    updatedAt: now.toISOString(),
    periods: Object.fromEntries(['today', 'month', 'allTime'].map((periodName) => [periodName, {
      clients: { opencode: 50 },
      sessions: { 'opencode:o1': session('opencode', 'o1', 50) }
    }]))
  }, 'opencode', now);
  assert.equal(pruneArchivedClientUsage(ordinary, 'opencode').clients.opencode, undefined);
});

// Provenance has to decide this, not the client id or the totals. Real captures
// can carry no session detail (a locally-parsed client, or a record written
// before sessions were kept), and then the aggregate fallback is the only path.
// A post-split Pi-only entry and a pre-split merged one are byte-identical apart
// from the generation marker, so the two must behave differently.
test('provenance, not the client id, decides whether a Pi snapshot is merged', () => {
  const now = localNoon(2026, 9, 1);
  const period = { totalTokens: 100, costUsd: 0, models: { gpt: 100 }, modelCosts: {}, sessions: {} };
  const entry = (generation) => ({
    version: 1,
    clients: {
      pi: {
        client: 'pi',
        capturedAt: now.toISOString(),
        day: localDayKey(now),
        month: localDayKey(now).slice(0, 7),
        ...(generation === undefined ? {} : { clientIdentityGeneration: generation }),
        periods: { today: period, month: period, allTime: period }
      }
    }
  });
  const live = liveSummary(now, { omp: [['ompFresh', 40]] });

  // Marked: this entry is genuinely Pi, so the live Oh My Pi row is additional.
  const fresh = applyArchivedClientUsage(live, entry(2), { activeClients: 'omp', now });
  assert.equal(fresh.periods.allTime.totalTokens, 140, 'a post-split Pi entry keeps Oh My Pi separate');

  // Unmarked: written before the split, so it may already contain Oh My Pi.
  const legacy = applyArchivedClientUsage(live, entry(undefined), { activeClients: 'omp', now });
  assert.equal(legacy.periods.allTime.totalTokens, 100, 'a pre-split entry nets out the live Oh My Pi row');
});

// The same distinction on the prune side: pruning must drop an ordinary client
// but keep a pre-split snapshot, which is the only holder of the other product.
test('provenance, not the client id, decides whether pruning keeps a Pi snapshot', () => {
  const now = localNoon(2026, 9, 1);
  const period = { totalTokens: 100, costUsd: 0, models: { gpt: 100 }, modelCosts: {}, sessions: {} };
  const legacy = {
    version: 1,
    clients: {
      pi: {
        client: 'pi',
        capturedAt: now.toISOString(),
        day: localDayKey(now),
        month: localDayKey(now).slice(0, 7),
        periods: { today: period, month: period, allTime: period }
      }
    }
  };
  assert.ok(pruneArchivedClientUsage(legacy, 'pi').clients.pi, 'a pre-split snapshot survives');
  const marked = JSON.parse(JSON.stringify(legacy));
  marked.clients.pi.clientIdentityGeneration = 2;
  assert.equal(
    pruneArchivedClientUsage(marked, 'pi').clients.pi, undefined,
    'a post-split entry is an ordinary client and prunes as before'
  );
});

// Netting out a session has to remove its model rows too: leaving the archived
// model map whole would replay the same tokens a second time through the
// per-model totals, so the breakdown would say 100 while the tool total says 60.
test('a merged snapshot nets out the removed sessions model rows too', () => {
  const now = localNoon(2026, 9, 1);
  const applied = applyArchivedClientUsage(
    liveSummary(now, { omp: [['omp1', 40]] }),
    legacyMergedArchive(now),
    { activeClients: 'omp', now }
  );
  const allTime = applied.periods.allTime;
  assert.equal(allTime.totalTokens, 100);
  assert.equal(allTime.models.gpt, 100, 'model totals must shrink with the token total');
  assert.equal(allTime.clientModels.pi.gpt, 60);
  assert.equal(allTime.clientModels.omp.gpt, 40);
});

test('a merged snapshot nets out the removed sessions model costs too', () => {
  const now = localNoon(2026, 9, 1);
  const sessions = {
    'pi:pi1': { ...session('pi', 'pi1', 60), costUsd: 6, modelCosts: { gpt: 6 } },
    'pi:omp1': { ...session('pi', 'omp1', 40), costUsd: 4, modelCosts: { gpt: 4 } }
  };
  const period = { totalTokens: 100, costUsd: 10, models: { gpt: 100 }, modelCosts: { gpt: 10 }, sessions };
  const archive = {
    version: 1,
    clients: {
      pi: {
        client: 'pi',
        capturedAt: now.toISOString(),
        day: localDayKey(now),
        month: localDayKey(now).slice(0, 7),
        periods: { today: period, month: period, allTime: period }
      }
    }
  };
  const applied = applyArchivedClientUsage(
    liveSummary(now, { omp: [['omp1', 40]] }),
    archive,
    { activeClients: 'omp', now }
  );
  const allTime = applied.periods.allTime;
  assert.equal(allTime.totalTokens, 100);
  // The live scan owns the session now, so its archived cost leaves with it.
  assert.equal(allTime.costUsd, 6);
  assert.equal(allTime.modelCosts.gpt, 6);
});

// Session ids are matched only inside the split pair: an unrelated client that
// happens to mint the same id has no overlap with the snapshot at all.
test('an unrelated client sharing a session id does not eat the merged snapshot', () => {
  const now = localNoon(2026, 9, 1);
  const applied = applyArchivedClientUsage(
    liveSummary(now, { claude: [['omp1', 40]] }),
    legacyMergedArchive(now),
    { activeClients: 'claude', now }
  );
  assert.equal(applied.periods.allTime.totalTokens, 140, 'archived 100 + unrelated live 40');
  assert.ok(applied.periods.allTime.sessions['pi:omp1'], 'the archived session must survive');
});

// A merged snapshot and a separately-archived Oh My Pi entry hold the same
// session under two ids. The archive lists `pi` first — it is the older entry —
// so unless merged entries replay last the overlap is counted twice, and
// `allTime` never expires, so the inflation would be permanent.
test('a merged Pi snapshot nets out an Oh My Pi entry archived after it', () => {
  const now = localNoon(2026, 9, 1);
  const archive = legacyMergedArchive(now);
  const ompPeriod = {
    totalTokens: 40,
    costUsd: 0,
    models: { gpt: 40 },
    modelCosts: {},
    sessions: { 'omp:omp1': session('omp', 'omp1', 40) }
  };
  archive.clients.omp = {
    client: 'omp',
    capturedAt: now.toISOString(),
    day: localDayKey(now),
    month: localDayKey(now).slice(0, 7),
    clientIdentityGeneration: 2,
    periods: { today: ompPeriod, month: ompPeriod, allTime: ompPeriod }
  };
  const applied = applyArchivedClientUsage(liveSummary(now, {}), archive, { activeClients: '', now });
  assert.equal(applied.periods.allTime.totalTokens, 100, '60 archived Pi + 40 archived Oh My Pi, once');
});

// Untracking Pi again must not overwrite the merged snapshot with a Pi-only
// one: the Oh My Pi residue exists nowhere else once the session archive is
// off, so the recapture carries forward whatever the new Pi rows do not cover.
test('recapturing Pi carries the merged snapshot residue forward', () => {
  const now = localNoon(2026, 9, 1);
  const record = {
    updatedAt: now.toISOString(),
    periods: Object.fromEntries(['today', 'month', 'allTime'].map((periodName) => [periodName, {
      clients: { pi: 60 },
      clientModels: { pi: { gpt: 60 } },
      sessions: { 'pi:pi1': session('pi', 'pi1', 60) }
    }]))
  };
  const recaptured = captureArchivedClientUsage(legacyMergedArchive(now), record, 'pi', now);
  const entry = recaptured.clients.pi;
  assert.equal(entry.clientIdentityGeneration, undefined, 'still a merged snapshot');
  assert.equal(entry.periods.allTime.totalTokens, 100, '60 recaptured Pi + 40 carried Oh My Pi');
  assert.deepEqual(Object.keys(entry.periods.allTime.sessions).sort(), ['pi:omp1', 'pi:pi1']);

  // End to end: with nothing tracked, the recaptured archive still totals 100.
  const applied = applyArchivedClientUsage(liveSummary(now, {}), recaptured, { activeClients: '', now });
  assert.equal(applied.periods.allTime.totalTokens, 100);
});

// With the Claude Desktop split turned off, a post-split `claude` snapshot is
// a merged snapshot again: prune keeps it and apply nets live rows out of it.
test('a disabled Claude Desktop split reaches both apply and prune', () => {
  const now = localNoon(2026, 9, 1);
  const period = { totalTokens: 100, costUsd: 0, models: { opus: 100 }, modelCosts: {}, sessions: {} };
  const archive = {
    version: 1,
    clients: {
      claude: {
        client: 'claude',
        capturedAt: now.toISOString(),
        day: localDayKey(now),
        month: localDayKey(now).slice(0, 7),
        clientIdentityGeneration: CLIENT_IDENTITY_GENERATION,
        periods: { today: period, month: period, allTime: period }
      }
    }
  };
  assert.equal(pruneArchivedClientUsage(archive, 'claude').clients.claude, undefined,
    'split on: a post-split claude entry prunes as an ordinary client');
  assert.ok(pruneArchivedClientUsage(archive, 'claude', { claudeDesktopSplitEnabled: false }).clients.claude,
    'split off: the claude entry is merged again and survives pruning');

  const live = { periods: { today: {}, month: {}, allTime: {} } };
  const on = applyArchivedClientUsage(live, archive, { activeClients: 'claude', now });
  assert.equal(Number(on.periods.allTime.totalTokens || 0), 0, 'split on: tracked claude skips its archived copy');
  const off = applyArchivedClientUsage(live, archive, { activeClients: 'claude', now, claudeDesktopSplitEnabled: false });
  assert.equal(off.periods.allTime.totalTokens, 100, 'split off: the merged remainder is replayed');
});

test('canonicalSummary replay matches full replay, shares live rows, and preserves between-entry normalization', () => {
  const freeze = (v) => {
    if (v && typeof v === 'object' && !Object.isFrozen(v)) {
      for (const c of Object.values(v)) freeze(c);
      Object.freeze(v);
    }
    return v;
  };
  const now = localNoon(2026, 9, 1);
  const day = localDayKey(now);
  const month = day.slice(0, 7);
  const makePeriod = (entries) => normalizePeriod(liveSummary(now, entries).periods.allTime);
  const live = freeze({
    updatedAt: now.toISOString(),
    today: makePeriod({ codex: [['c1', 50]] }),
    month: makePeriod({ codex: [['c1', 50], ['c2', 75]] }),
    allTime: makePeriod({ codex: [['c1', 50], ['c2', 75]], omp: [['omp1', 40]] }),
    nativeRanges: { last7: makePeriod({ codex: [['c1', 50], ['c2', 75]] }) }
  });
  const captured = captureArchivedClientUsage(
    legacyMergedArchive(now),
    liveSummary(now, { hermes: [['h1', 30]], cline: [['cl1', 20]] }),
    ['hermes', 'cline'],
    now
  );
  const opts = { activeClients: 'codex,omp', now, shareSessions: true, canonicalSummary: true };
  const baseline = applyArchivedClientUsage(live, captured, { activeClients: 'codex,omp', now });
  const fast = applyArchivedClientUsage(live, captured, opts);
  assert.deepEqual(JSON.parse(JSON.stringify(fast)), JSON.parse(JSON.stringify(baseline)));
  assert.equal(fast.allTime.sessions['codex:c1'], live.allTime.sessions['codex:c1']);
  assert.equal(fast.nativeRanges.last7.sessions['codex:c1'], live.nativeRanges.last7.sessions['codex:c1']);

  // Between-entry aggregate normalization: Pi imbalance (total 20, output 100) + uppercase GPT-5 before Cursor/Gemini.
  const imbalanced = {
    allTime: normalizePeriod({
      totalTokens: 80, unclassifiedTokens: 10, capabilities: { tokenComponents: false },
      clients: { omp: 80 }, clientUnclassifiedTokens: { omp: 10 },
      models: { 'gpt-5': 80 }, modelUnclassifiedTokens: { 'gpt-5': 10 },
      clientModels: { omp: { 'gpt-5': 80 } }, sessions: {}
    })
  };
  const multi = {
    version: 1,
    clients: {
      pi: {
        client: 'pi', capturedAt: now.toISOString(), day, month, clientIdentityGeneration: 2,
        periods: { allTime: { totalTokens: 20, costUsd: 0.02, models: { 'GPT-5': 20 }, modelCosts: { 'GPT-5': 0.02 }, sessions: { 'pi:s1': { client: 'pi', sessionId: 's1', totalTokens: 100, outputTokens: 100, costUsd: 0.1, models: { 'GPT-5': 100 } } } } }
      },
      cursor: {
        client: 'cursor', capturedAt: now.toISOString(), day, month, clientIdentityGeneration: 2,
        periods: { allTime: { totalTokens: 110, costUsd: 0.11, models: { 'gpt-5': 110 }, modelCosts: { 'gpt-5': 0.11 }, sessions: { 'cursor:c1': { client: 'cursor', sessionId: 'c1', totalTokens: 10, outputTokens: 10, models: { 'gpt-5': 10 } } } } }
      }
    }
  };
  const multiFast = applyArchivedClientUsage(imbalanced, multi, { activeClients: 'omp', now, shareSessions: true, canonicalSummary: true });
  const multiBase = applyArchivedClientUsage(imbalanced, multi, { activeClients: 'omp', now });
  assert.equal(multiFast.allTime.totalTokens, 210);
  assert.equal(multiFast.allTime.outputTokens, 110);
  assert.equal(multiFast.allTime.unclassifiedTokens, 100);
  assert.deepEqual(multiFast.allTime.models, { 'gpt-5': 210 });
  assert.deepEqual(JSON.parse(JSON.stringify(multiFast)), JSON.parse(JSON.stringify(multiBase)));
});
