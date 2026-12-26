'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { LEGACY_SYNC_PAYLOAD_BUDGET_BYTES, SYNC_PAYLOAD_BUDGET_BYTES, postSyncPayload, serializeSyncPayload, syncPayload } = require('../../src/shared/syncPayload');

test('sync payload preserves optional bounded project model attribution', () => {
  const summary = {
    deviceId: 'project-models',
    allTime: {
      totalTokens: 100,
      projects: {
        app: {
          label: 'App',
          tokens: 100,
          clients: { codex: 100 },
          models: { 'gpt-5': 75 }
        }
      }
    }
  };
  const { payload } = serializeSyncPayload(summary);

  assert.equal(payload.allTime.projects.app.tokens, 100);
  assert.deepEqual(JSON.parse(JSON.stringify(payload.allTime.projects.app.models)), { 'gpt-5': 75 });
  assert.equal(summary.allTime.projects.app.models['gpt-5'], 75, 'serialization does not mutate the source');
});

test('syncPayload preserves nullish inputs', () => {
  assert.equal(syncPayload(null), null);
  assert.equal(syncPayload(undefined), undefined);
});

test('a Today timing map that cannot fit is omitted as a unit and sessions can use the space', () => {
  const modelThroughput = Object.fromEntries(Array.from({ length: 13000 }, (_, i) => [
    `model-${i}-${'x'.repeat(20)}`, { timedTokens: 1, timedOutputTokens: 1, timedDurationMs: 1 }
  ]));
  const today = { totalTokens: 13000, outputTokens: 13000, timedTokens: 13000, timedOutputTokens: 13000, timedDurationMs: 13000,
    modelThroughput, sessions: { 'codex:s1': { client: 'codex', sessionId: 's1', totalTokens: 13000 } } };
  const projects = { keep: { label: 'Keep', tokens: 13000 } };
  const summary = { deviceId: 'a', today, month: today, allTime: { ...today, projects } };
  const serialized = serializeSyncPayload(summary, { maxBytes: 1024 });
  assert.ok(serialized.bytes <= 1024);
  for (const name of ['today', 'month', 'allTime']) {
    assert.equal(Object.hasOwn(serialized.payload[name], 'modelThroughput'), false);
    assert.equal(serialized.payload[name].totalTokens, 13000);
    assert.strictEqual(summary[name].modelThroughput, modelThroughput);
  }
  assert.deepEqual(serialized.payload.today.sessions, today.sessions);
  assert.deepEqual(serialized.payload.allTime.projects, projects);
  assert.equal(serialized.payload.sessionDetailsOmitted, undefined);
  const { normalizePeriod } = require('../../src/shared/usage');
  assert.equal(normalizePeriod(serialized.payload.today).modelThroughput, undefined);
});

test('413 recovery can omit model detail even when the original body fits the default budget', async () => {
  const today = { totalTokens: 10, modelThroughput: { alpha: { timedTokens: 10, timedOutputTokens: 2, timedDurationMs: 1000 } } };
  const requests = [];
  const result = await postSyncPayload(async (_url, request) => {
    requests.push(JSON.parse(request.body));
    return { status: requests.length === 1 ? 413 : 200, arrayBuffer: async () => new ArrayBuffer(0) };
  }, 'https://hub.invalid/api/ingest', { summary: { deviceId: 'a', today } });
  assert.equal(result.retried, true);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0].today.modelThroughput, today.modelThroughput);
  assert.equal(Object.hasOwn(requests[1].today, 'modelThroughput'), false);
  assert.equal(requests[1].today.totalTokens, 10);
  assert.ok(today.modelThroughput);
});

test('syncPayload preserves the upload interval used by hub staleness checks', () => {
  const payload = syncPayload({
    deviceId: 'dev-a',
    syncUploadIntervalMs: 20 * 60 * 1000,
    limits: { providers: [] }
  });

  assert.equal(payload.syncUploadIntervalMs, 20 * 60 * 1000);
});

test('syncPayload carries OS version metadata to the hub', () => {
  const payload = syncPayload({
    deviceId: 'dev-a',
    osName: 'macOS',
    osVersion: '26.0',
    limits: { providers: [] }
  });

  assert.equal(payload.osName, 'macOS');
  assert.equal(payload.osVersion, '26.0');
});

test('syncPayload keeps locally resolved conversation titles off the hub wire', () => {
  const summary = {
    deviceId: 'dev-a',
    today: {
      totalTokens: 10,
      sessions: {
        'codex:thread-a': {
          client: 'codex',
          sessionId: 'thread-a',
          title: 'Private local title',
          sessionKind: 'background-review',
          totalTokens: 10
        }
      }
    },
    month: {
      totalTokens: 10,
      sessions: {
        'codex:thread-a': {
          client: 'codex',
          sessionId: 'thread-a',
          title: 'Private local title',
          totalTokens: 10
        }
      }
    },
    allTime: { totalTokens: 10 },
    limits: { providers: [] }
  };

  const payload = syncPayload(summary);

  assert.equal(Object.hasOwn(payload.today.sessions['codex:thread-a'], 'title'), false);
  assert.equal(Object.hasOwn(payload.month.sessions['codex:thread-a'], 'title'), false);
  assert.equal(payload.today.sessions['codex:thread-a'].sessionKind, 'background-review');
  assert.equal(summary.today.sessions['codex:thread-a'].title, 'Private local title');
});

test('syncPayload bounds uploads by omitting all-time sessions', () => {
  const summary = {
    deviceId: 'dev-a',
    today: { totalTokens: 10, sessions: { today: { totalTokens: 10 } } },
    month: { totalTokens: 20, sessions: { month: { totalTokens: 20 } } },
    allTime: {
      totalTokens: 30,
      clients: { claude: 30 },
      models: { opus: 30 },
      sessions: { old: { totalTokens: 30 } }
    },
    history: {
      daily: [{ date: '2026-07-11', totalTokens: 10 }],
      dailyTotals: [{ date: '2025-01-01', tokens: 10, cost: 1, activeTimeMs: 1000 }],
      summary: { activeDays: 1, activeDaysComplete: true }
    },
    limits: { providers: [] }
  };

  const payload = syncPayload(summary);

  assert.equal(Object.hasOwn(payload.allTime, 'sessions'), false);
  assert.deepEqual(payload.today, summary.today);
  assert.deepEqual(payload.month, summary.month);
  assert.deepEqual(payload.allTime.clients, summary.allTime.clients);
  assert.deepEqual(payload.allTime.models, summary.allTime.models);
  assert.deepEqual(payload.history, summary.history);
  assert.equal(summary.allTime.sessions.old.totalTokens, 30);
});

test('syncPayload keeps component detail for fixed ranges without carrying it across all 370 days', () => {
  const daily = Array.from({ length: 370 }, (_, index) => {
    const date = new Date(Date.UTC(2025, 7, 9 + index)).toISOString().slice(0, 10);
    const perClient = {};
    const perModel = {};
    for (let entry = 0; entry < 10; entry += 1) {
      perClient[`client-${entry}`] = {
        tokens: 123456,
        cost: 1.234567,
        messages: 12,
        cacheReadTokens: 100000,
        cacheWriteTokens: 10000,
        outputTokens: 3456,
        unclassifiedTokens: 0
      };
      perModel[`model-${entry}`] = {
        tokens: 123456,
        cost: 1.234567,
        cacheReadTokens: 100000,
        cacheWriteTokens: 10000,
        outputTokens: 3456,
        unclassifiedTokens: 0
      };
    }
    return {
      date,
      tokens: 1234560,
      cost: 12.34567,
      messages: 120,
      activeTimeMs: 12345,
      cacheReadTokens: 1000000,
      cacheWriteTokens: 100000,
      outputTokens: 34560,
      unclassifiedTokens: 0,
      tokenComponentsAvailable: true,
      perClient,
      perModel
    };
  });
  const summary = {
    deviceId: 'component-heavy',
    periodWindows: { today: { key: '2026-08-13', endsAt: '2026-08-14T00:00:00.000Z' } },
    today: { totalTokens: 1 },
    month: { totalTokens: 1 },
    allTime: { totalTokens: 1 },
    history: { daily, monthly: [], summary: {} },
    limits: { providers: [] }
  };

  const { payload, bytes } = serializeSyncPayload(summary);
  assert.ok(bytes <= SYNC_PAYLOAD_BUDGET_BYTES);
  assert.equal(payload.history.daily.at(-1).tokenComponentsAvailable, true);
  assert.equal(payload.history.daily.at(-30).perClient['client-0'].cacheReadTokens, 100000);
  assert.equal(Object.hasOwn(payload.history.daily.at(-31), 'tokenComponentsAvailable'), false);
  assert.equal(Object.hasOwn(payload.history.daily.at(-31), 'unclassifiedTokens'), false);
  assert.equal(Object.hasOwn(payload.history.daily.at(-31).perModel['model-0'], 'outputTokens'), false);
  assert.equal(summary.history.daily[0].tokenComponentsAvailable, true);
});

test('serializeSyncPayload drops History components when Month sessions cannot make room', () => {
  const row = {
    date: '2026-08-13',
    tokens: 100,
    cost: 1,
    cacheReadTokens: 60,
    cacheWriteTokens: 10,
    outputTokens: 20,
    unclassifiedTokens: 0,
    tokenComponentsAvailable: true,
    perClient: {
      claude: {
        tokens: 100, cost: 1,
        cacheReadTokens: 60, cacheWriteTokens: 10, outputTokens: 20, unclassifiedTokens: 0
      }
    },
    perModel: {
      opus: {
        tokens: 100, cost: 1,
        cacheReadTokens: 60, cacheWriteTokens: 10, outputTokens: 20, unclassifiedTokens: 0
      }
    }
  };
  const summary = {
    deviceId: 'dev-a',
    periodWindows: { today: { key: '2026-08-13' } },
    today: { totalTokens: 1, sessions: { keep: { totalTokens: 1 } } },
    month: { totalTokens: 1 },
    allTime: { totalTokens: 1, projects: { keep: { label: 'Keep', tokens: 1 } } },
    history: { daily: [row], monthly: [], summary: {} }
  };
  const full = serializeSyncPayload(summary, { maxBytes: Number.MAX_SAFE_INTEGER });
  const compact = serializeSyncPayload(summary, { maxBytes: full.bytes - 1 });

  assert.ok(compact.bytes <= full.bytes - 1);
  assert.equal(Object.hasOwn(compact.payload.history.daily[0], 'tokenComponentsAvailable'), false);
  assert.equal(Object.hasOwn(compact.payload.history.daily[0], 'unclassifiedTokens'), false);
  assert.ok(compact.payload.today.sessions.keep);
  assert.ok(compact.payload.allTime.projects.keep);
});

test('serializeSyncPayload trims Month sessions before 30-day History components', () => {
  const counts = { tokens: 100, cost: 1, cacheReadTokens: 60, cacheWriteTokens: 10, outputTokens: 20, unclassifiedTokens: 0 };
  const daily = Array.from({ length: 30 }, (_, index) => ({
    date: `2026-09-${String(index + 1).padStart(2, '0')}`,
    ...counts,
    tokenComponentsAvailable: true,
    perClient: { claude: counts },
    perModel: Object.fromEntries(Array.from({ length: 8 }, (_, model) => [`model-${model}`, counts]))
  }));
  const session = { client: 'claude', totalTokens: 100, projectId: 'sha256:p', projectLabel: 'x'.repeat(400) };
  const summary = {
    deviceId: 'busy-month',
    periodWindows: { today: { key: '2026-09-30' } },
    today: { totalTokens: 100, sessions: { 'claude:live': { ...session, sessionId: 'live' } } },
    month: {
      totalTokens: 600_000,
      sessions: Object.fromEntries(Array.from({ length: 6000 }, (_, index) => [`claude:s${index}`, {
        ...session, sessionId: `s${index}`, lastUsedAt: new Date(Date.UTC(2026, 8, 1) + index * 60_000).toISOString()
      }]))
    },
    allTime: { totalTokens: 600_000, projects: { keep: { label: 'Keep', tokens: 1 } } },
    history: { daily, monthly: [], summary: {} }
  };

  const { payload, bytes } = serializeSyncPayload(summary);
  assert.ok(bytes <= SYNC_PAYLOAD_BUDGET_BYTES);
  assert.deepEqual(payload.history.daily, daily);
  assert.ok(payload.month.sessions['claude:s5999']);
  assert.equal(Object.keys(payload.month.sessions).length + payload.sessionDetailsOmitted.month, 6000);
  assert.ok(payload.today.sessions['claude:live']);

  // Just over budget: components alone used to make room here, so the project
  // rollup must not become the new casualty.
  const full = serializeSyncPayload(summary, { maxBytes: Number.MAX_SAFE_INTEGER });
  const slightly = serializeSyncPayload(summary, { maxBytes: full.bytes - 1 });
  assert.ok(slightly.bytes < full.bytes);
  assert.deepEqual(slightly.payload.history.daily, daily);
  assert.ok(slightly.payload.allTime.projects.keep);
  assert.ok(slightly.payload.sessionDetailsOmitted.month > 0);
});

test('serializeSyncPayload keeps payload reductions monotonic across components and projects', () => {
  const perClient = {};
  const perModel = {};
  for (let index = 0; index < 40; index += 1) {
    perClient[`client-${index}`] = {
      tokens: 100,
      cacheReadTokens: 60,
      cacheWriteTokens: 10,
      outputTokens: 20,
      unclassifiedTokens: 0
    };
    perModel[`model-${index}`] = {
      tokens: 100,
      cacheReadTokens: 60,
      cacheWriteTokens: 10,
      outputTokens: 20,
      unclassifiedTokens: 0
    };
  }
  const summary = {
    deviceId: 'combined-reductions',
    periodWindows: { today: { key: '2026-08-13' } },
    today: { totalTokens: 1 },
    month: { totalTokens: 1 },
    allTime: {
      totalTokens: 1,
      projects: {
        large: { label: 'x'.repeat(12_000), tokens: 1, clients: { claude: 1 } }
      }
    },
    history: {
      daily: [{
        date: '2026-08-13',
        tokens: 4_000,
        cacheReadTokens: 2_400,
        cacheWriteTokens: 400,
        outputTokens: 800,
        unclassifiedTokens: 0,
        tokenComponentsAvailable: true,
        perClient,
        perModel
      }],
      monthly: [],
      summary: {}
    }
  };
  const unlimited = { maxBytes: Number.MAX_SAFE_INTEGER };
  const withoutComponents = serializeSyncPayload(summary, {
    ...unlimited,
    omitHistoryTokenComponents: true
  });
  const withoutProjects = serializeSyncPayload(summary, {
    ...unlimited,
    omitAllTimeProjects: true
  });
  const withoutBoth = serializeSyncPayload(summary, {
    ...unlimited,
    omitHistoryTokenComponents: true,
    omitAllTimeProjects: true
  });
  const singleReductionFloor = Math.min(withoutComponents.bytes, withoutProjects.bytes);
  assert.ok(withoutBoth.bytes < singleReductionFloor);
  const maxBytes = Math.floor((withoutBoth.bytes + singleReductionFloor) / 2);

  const compact = serializeSyncPayload(summary, { maxBytes });

  assert.ok(compact.bytes <= maxBytes);
  assert.equal(compact.payload.allTimeProjectsOmitted, true);
  assert.equal(Object.hasOwn(compact.payload.history.daily[0], 'tokenComponentsAvailable'), false);
  assert.equal(Object.hasOwn(compact.payload.history.daily[0].perClient['client-0'], 'cacheReadTokens'), false);
});

test('serializeSyncPayload omits oversized all-time daily totals and marks history incomplete', () => {
  const dailyTotals = Array.from({ length: 40 }, (_, index) => ({
    date: new Date(Date.UTC(2026, 0, index + 1)).toISOString().slice(0, 10),
    tokens: 1000 + index,
    cost: index / 10,
    activeTimeMs: index * 1000
  }));
  const summary = {
    deviceId: 'large-calendar',
    today: { totalTokens: 10 },
    month: { totalTokens: 20 },
    allTime: { totalTokens: 30 },
    history: {
      daily: dailyTotals.slice(-2),
      dailyTotals,
      summary: { activeDays: 40, activeDaysComplete: true }
    }
  };

  const { payload, bytes } = serializeSyncPayload(summary, { maxBytes: 500 });

  assert.ok(bytes <= 500, `expected ${bytes} bytes to fit the test budget`);
  assert.equal(Object.hasOwn(payload.history, 'dailyTotals'), false);
  assert.equal(payload.history.dailyTotalsOmitted, 40);
  assert.equal(payload.history.summary.activeDaysComplete, false);
  assert.equal(summary.history.dailyTotals.length, 40);
  assert.equal(summary.history.summary.activeDaysComplete, true);
});

test('syncPayload strips recomputable projects and keeps bounded all-time projects', () => {
  const summary = {
    today: { sessions: { a: { totalTokens: 1 } }, projects: { today: { tokens: 1 } } },
    month: { sessions: { a: { totalTokens: 1 } }, projects: { month: { tokens: 1 } } },
    allTime: { sessions: { a: { totalTokens: 1 } }, projects: { total: { label: 'Total', tokens: 1, clients: {} } } }
  };
  const payload = syncPayload(summary);
  assert.equal(Object.hasOwn(payload.today, 'projects'), false);
  assert.equal(Object.hasOwn(payload.month, 'projects'), false);
  assert.equal(Object.hasOwn(payload.allTime, 'sessions'), false);
  assert.equal(payload.allTime.projects.total.tokens, 1);
  assert.equal(Object.hasOwn(payload, 'allTimeProjectsOmitted'), false);
  assert.ok(summary.today.projects.today);
});

test('syncPayload strips project metadata when project tracking is disabled', () => {
  const summary = {
    projectsEnabled: false,
    today: {
      sessions: { a: { client: 'codex', projectId: 'sha256:private', projectLabel: 'Private App', project_id: 'legacy-id', project_label: 'Legacy App', totalTokens: 1 } },
      projects: { private: { label: 'Private App', tokens: 1 } }
    },
    month: {
      sessions: { a: { client: 'codex', projectId: 'sha256:private', projectLabel: 'Private App', totalTokens: 1 } },
      projects: { private: { label: 'Private App', tokens: 1 } }
    },
    allTime: { projects: { private: { label: 'Private App', tokens: 1 } } },
    allTimeProjectsIncomplete: true
  };

  const payload = syncPayload(summary);

  assert.equal(payload.projectsEnabled, false);
  assert.equal(Object.hasOwn(payload.today, 'projects'), false);
  assert.equal(Object.hasOwn(payload.today.sessions.a, 'projectId'), false);
  assert.equal(Object.hasOwn(payload.today.sessions.a, 'projectLabel'), false);
  assert.equal(Object.hasOwn(payload.today.sessions.a, 'project_id'), false);
  assert.equal(Object.hasOwn(payload.today.sessions.a, 'project_label'), false);
  assert.equal(Object.hasOwn(payload.month.sessions.a, 'projectId'), false);
  assert.equal(Object.hasOwn(payload.month.sessions.a, 'projectLabel'), false);
  assert.equal(Object.hasOwn(payload.allTime, 'projects'), false);
  assert.equal(Object.hasOwn(payload, 'allTimeProjectsIncomplete'), false);
  assert.equal(summary.today.sessions.a.projectLabel, 'Private App');
});

test('serializeSyncPayload drops only all-time projects when they exceed the byte budget', () => {
  const summary = {
    deviceId: 'dev',
    today: { totalTokens: 10, sessions: { current: { totalTokens: 10 } } },
    month: { totalTokens: 20, sessions: { current: { totalTokens: 20 } } },
    allTime: {
      totalTokens: 30,
      sessions: { old: { totalTokens: 30 } },
      projects: { huge: { label: 'x'.repeat(400), tokens: 30, costUsd: 1, clients: { codex: 30 } } }
    }
  };
  const { payload, bytes } = serializeSyncPayload(summary, { maxBytes: 400 });
  assert.equal(payload.allTimeProjectsOmitted, true);
  assert.equal(Object.hasOwn(payload.allTime, 'projects'), false);
  assert.equal(Object.hasOwn(payload.allTime, 'sessions'), false);
  assert.deepEqual(payload.today.sessions, summary.today.sessions);
  assert.deepEqual(payload.month.sessions, summary.month.sessions);
  assert.equal(payload.allTime.totalTokens, 30);
  assert.ok(bytes < 400);
});

test('postSyncPayload retries a legacy 413 once without all-time projects', async () => {
  const bodies = [];
  const responses = [
    { status: 413, ok: false, async arrayBuffer() { return new ArrayBuffer(0); } },
    { status: 200, ok: true }
  ];
  const logs = [];
  const { response, payload, retried } = await postSyncPayload(async (_url, options) => {
    bodies.push(JSON.parse(options.body));
    return responses.shift();
  }, 'http://hub/api/ingest', {
    summary: {
      periodWindows: { today: { key: '2026-08-13' } },
      history: {
        daily: [{
          date: '2026-08-13', tokens: 5, cacheReadTokens: 5,
          tokenComponentsAvailable: true, perClient: {}, perModel: {}
        }]
      },
      allTime: { totalTokens: 5, projects: { app: { label: 'App', tokens: 5, clients: {} } } }
    },
    logger: (message) => logs.push(message)
  });

  assert.equal(response.status, 200);
  assert.equal(retried, true);
  assert.equal(Object.hasOwn(bodies[0].allTime, 'projects'), true);
  assert.equal(Object.hasOwn(bodies[1].allTime, 'projects'), false);
  assert.equal(bodies[0].history.daily[0].tokenComponentsAvailable, true);
  assert.equal(Object.hasOwn(bodies[1].history.daily[0], 'tokenComponentsAvailable'), false);
  assert.equal(payload.allTimeProjectsOmitted, true);
  assert.equal(logs.length, 1);
});

test('postSyncPayload retries a legacy 413 when only History components can be reduced', async () => {
  const bodies = [];
  const responses = [
    { status: 413, ok: false, async arrayBuffer() { return new ArrayBuffer(0); } },
    { status: 200, ok: true }
  ];
  const { response, retried } = await postSyncPayload(async (_url, options) => {
    bodies.push(JSON.parse(options.body));
    return responses.shift();
  }, 'http://hub/api/ingest', {
    summary: {
      periodWindows: { today: { key: '2026-08-13' } },
      history: {
        daily: [{
          date: '2026-08-13', tokens: 100, cacheReadTokens: 60,
          cacheWriteTokens: 10, outputTokens: 20,
          tokenComponentsAvailable: true, perClient: {}, perModel: {}
        }]
      },
      allTime: { totalTokens: 100 }
    }
  });

  assert.equal(response.status, 200);
  assert.equal(retried, true);
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].history.daily[0].tokenComponentsAvailable, true);
  assert.equal(Object.hasOwn(bodies[1].history.daily[0], 'tokenComponentsAvailable'), false);
});

test('postSyncPayload retries a 413 within the legacy 1 MiB budget', async () => {
  const bodies = [];
  const responses = [
    { status: 413, ok: false, async arrayBuffer() { return new ArrayBuffer(0); } },
    { status: 200, ok: true }
  ];
  const sessionCount = 6000;
  const sessions = Object.fromEntries(Array.from({ length: sessionCount }, (_, index) => [
    `claude:s${index}`,
    {
      client: 'claude',
      sessionId: `s${index}`,
      totalTokens: 100,
      lastUsedAt: `2026-07-${String((index % 28) + 1).padStart(2, '0')}T00:00:00.000Z`,
      projectId: 'sha256:large',
      projectLabel: 'x'.repeat(256),
      models: { opus: 100 }
    }
  ]));
  const { response, retried, payload } = await postSyncPayload(async (_url, options) => {
    bodies.push(options.body);
    return responses.shift();
  }, 'http://hub/api/ingest', {
    summary: {
      deviceId: 'legacy-hub',
      month: { totalTokens: sessionCount * 100, sessions },
      allTime: { totalTokens: sessionCount * 100 }
    }
  });

  assert.equal(response.status, 200);
  assert.equal(retried, true);
  assert.ok(Buffer.byteLength(bodies[0], 'utf8') > 1024 * 1024);
  assert.ok(Buffer.byteLength(bodies[1], 'utf8') <= LEGACY_SYNC_PAYLOAD_BUDGET_BYTES);
  assert.ok(payload.sessionDetailsOmitted.month > 0);
});

test('postSyncPayload fits oversized projects without logging inline omission', async () => {
  let postedBody = '';
  const logs = [];
  const { payload } = await postSyncPayload(async (_url, options) => {
    postedBody = options.body;
    return { status: 200, ok: true };
  }, 'http://hub/api/ingest', {
    summary: {
      deviceId: 'large-project-list',
      allTime: {
        totalTokens: 1,
        projects: { huge: { label: 'x'.repeat(SYNC_PAYLOAD_BUDGET_BYTES), tokens: 1, clients: { codex: 1 } } }
      }
    },
    logger: (message) => logs.push(message)
  });

  const postedBytes = Buffer.byteLength(postedBody, 'utf8');
  assert.equal(payload.allTimeProjectsOmitted, true);
  assert.ok(postedBytes <= SYNC_PAYLOAD_BUDGET_BYTES);
  assert.deepEqual(logs, []);
});

test('serializeSyncPayload keeps totals and projects while bounding large month session detail', () => {
  const sessions = {};
  for (let index = 0; index < 24; index += 1) {
    const key = `codex:session-${String(index).padStart(2, '0')}`;
    sessions[key] = {
      client: 'codex',
      sessionId: `session-${String(index).padStart(2, '0')}`,
      totalTokens: 1000 + index,
      costUsd: index / 100,
      messageCount: 10,
      startedAt: `2026-07-${String(index + 1).padStart(2, '0')}T08:00:00.000Z`,
      lastUsedAt: `2026-07-${String(index + 1).padStart(2, '0')}T09:00:00.000Z`,
      projectId: 'sha256:project',
      projectLabel: 'Token Monitor',
      models: { 'gpt-5': 1000 + index },
      modelCosts: { 'gpt-5': index / 100 },
      providers: { openai: 1000 + index }
    };
  }
  const todaySessions = { 'codex:today': { client: 'codex', sessionId: 'today', totalTokens: 50 } };
  const summary = {
    deviceId: 'large-month',
    projectsEnabled: true,
    today: { totalTokens: 50, sessions: todaySessions, projects: { today: { label: 'Today', tokens: 50, costUsd: 0, clients: { codex: 50 } } } },
    month: {
      totalTokens: 25000,
      costUsd: 2.76,
      clients: { codex: 25000 },
      models: { 'gpt-5': 25000 },
      sessions,
      projects: { 'token monitor': { label: 'Token Monitor', tokens: 25000, costUsd: 2.76, clients: { codex: 25000 } } }
    },
    allTime: { totalTokens: 50000 }
  };

  const { payload, body, bytes } = serializeSyncPayload(summary, { maxBytes: 3500 });
  const keptKeys = Object.keys(payload.month.sessions);
  const expectedOrder = Object.keys(sessions).reverse();

  assert.ok(bytes <= 3500, `expected ${bytes} bytes to fit the test budget`);
  assert.ok(keptKeys.length > 0 && keptKeys.length < Object.keys(sessions).length);
  assert.deepEqual(keptKeys, expectedOrder.slice(0, keptKeys.length));
  assert.equal(payload.sessionDetailsOmitted.month, Object.keys(sessions).length - keptKeys.length);
  assert.deepEqual(payload.month.projects, summary.month.projects);
  assert.deepEqual(payload.today.sessions, todaySessions);
  assert.equal(payload.month.totalTokens, 25000);
  assert.equal(payload.month.costUsd, 2.76);
  assert.equal(JSON.parse(body).month.totalTokens, 25000);
  assert.equal(Object.keys(summary.month.sessions).length, 24);
});

test('bounded session detail keeps project metadata private when tracking is disabled', () => {
  const sessions = Object.fromEntries(Array.from({ length: 50 }, (_, index) => [
    `codex:s${index}`,
    { client: 'codex', sessionId: `s${index}`, totalTokens: 10, projectId: 'sha256:private', projectLabel: 'Private App', lastUsedAt: `2026-07-${String((index % 28) + 1).padStart(2, '0')}T00:00:00.000Z` }
  ]));
  const summary = {
    projectsEnabled: false,
    month: { totalTokens: 500, sessions, projects: { private: { label: 'Private App', tokens: 500, clients: { codex: 500 } } } }
  };

  const { payload, bytes } = serializeSyncPayload(summary, { maxBytes: 1500 });

  assert.ok(bytes <= 1500);
  assert.ok(payload.sessionDetailsOmitted.month > 0);
  assert.equal(Object.hasOwn(payload.month, 'projects'), false);
  for (const session of Object.values(payload.month.sessions)) {
    assert.equal(Object.hasOwn(session, 'projectId'), false);
    assert.equal(Object.hasOwn(session, 'projectLabel'), false);
  }
  assert.equal(summary.month.sessions['codex:s0'].projectLabel, 'Private App');
});

test('serializeSyncPayload omits an oversized period project rollup as a final fallback', () => {
  const sessions = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [
    `codex:s${index}`,
    { client: 'codex', sessionId: `s${index}`, totalTokens: 100, lastUsedAt: `2026-07-${String(index + 1).padStart(2, '0')}T00:00:00.000Z`, projectId: `sha256:p${index}`, projectLabel: `Project ${index}` }
  ]));
  const projects = Object.fromEntries(Array.from({ length: 30 }, (_, index) => [
    `project-${index}`,
    { label: `Project ${index} ${'x'.repeat(256)}`, tokens: 100, costUsd: 0.1, clients: { codex: 100 } }
  ]));
  const summary = {
    deviceId: 'many-projects',
    month: { totalTokens: 2000, costUsd: 2, clients: { codex: 2000 }, sessions, projects },
    allTime: { totalTokens: 2000 }
  };

  const { payload, bytes } = serializeSyncPayload(summary, { maxBytes: 2200 });

  assert.ok(bytes <= 2200, `expected ${bytes} bytes to fit the test budget`);
  assert.equal(payload.month.totalTokens, 2000);
  assert.equal(payload.month.costUsd, 2);
  assert.equal(Object.hasOwn(payload.month, 'projects'), false);
  assert.equal(payload.periodProjectsOmitted.month, 30);
  assert.ok(payload.sessionDetailsOmitted.month > 0);
  assert.equal(Object.keys(summary.month.projects).length, 30);
});

test('postSyncPayload silently trims inline sessions without changing period totals', async () => {
  const sessionCount = 6000;
  const sessions = Object.fromEntries(Array.from({ length: sessionCount }, (_, index) => [
    `claude:s${index}`,
    { client: 'claude', sessionId: `s${index}`, totalTokens: 100, lastUsedAt: `2026-07-${String((index % 28) + 1).padStart(2, '0')}T00:00:00.000Z`, projectId: 'sha256:large', projectLabel: 'x'.repeat(256), models: { opus: 100 } }
  ]));
  const logs = [];
  let posted;
  const { response, payload } = await postSyncPayload(async (_url, options) => {
    posted = JSON.parse(options.body);
    return { status: 200, ok: true };
  }, 'http://hub/api/ingest', {
    summary: {
      deviceId: 'large',
      month: { totalTokens: sessionCount * 100, sessions, projects: { large: { label: 'Large', tokens: sessionCount * 100, costUsd: 0, clients: { claude: sessionCount * 100 } } } },
      allTime: { totalTokens: sessionCount * 100 }
    },
    logger: (message) => logs.push(message)
  });

  assert.equal(response.ok, true);
  assert.equal(posted.month.totalTokens, sessionCount * 100);
  assert.ok(Buffer.byteLength(JSON.stringify(posted), 'utf8') <= SYNC_PAYLOAD_BUDGET_BYTES);
  assert.deepEqual(posted.sessionDetailsOmitted, payload.sessionDetailsOmitted);
  assert.ok(payload.sessionDetailsOmitted.month > 0);
  assert.deepEqual(logs, []);
});


test('discarded allTime sessions are never accessed or cloned before text sanitization', () => {
  for (const syncSessionTitles of [false, true]) {
    let reads = 0;
    const session = { client: 'codex', sessionId: 'a', totalTokens: 1 };
    Object.defineProperty(session, 'title', { enumerable: true, get() { reads += 1; throw new Error('discarded title read'); } });
    const allTime = { totalTokens: 1 };
    Object.defineProperty(allTime, 'sessions', { enumerable: true, get() { reads += 1; throw new Error('discarded sessions read'); } });
    const summary = { deviceId: 'a', allTime, periods: { allTime: { totalTokens: 1, sessions: { a: session } } } };
    const serialized = serializeSyncPayload(summary, { syncSessionTitles, sessionTitleSyncGeneration: 1 });
    assert.equal(reads, 0);
    assert.equal(Object.hasOwn(serialized.payload.allTime, 'sessions'), false);
    assert.equal(Object.hasOwn(serialized.payload.periods.allTime, 'sessions'), false);
    assert.equal(serialized.payload.allTime.totalTokens, 1);
    assert.equal(Object.hasOwn(allTime, 'sessions'), true);
    assert.strictEqual(summary.periods.allTime.sessions.a, session);
  }
});


test('acknowledged History omission does not reintroduce compact daily totals', () => {
  const summary = {
    deviceId: 'acknowledged-calendar',
    history: {
      daily: [{ date: '2026-11-05', tokens: 10 }],
      dailyTotals: [{ date: '2024-01-01', tokens: 10, cost: 0, activeTimeMs: 0 }],
      summary: { activeDays: 1, activeDaysComplete: true }
    }
  };
  const { payload } = serializeSyncPayload(summary, { omitHistory: true });
  assert.equal(Object.hasOwn(payload, 'history'), false);
  assert.equal(summary.history.dailyTotals.length, 1);
});

test('new daily totals never evict legacy detail that already fits the sync budget', () => {
  const summary = {
    deviceId: 'calendar-priority',
    today: { totalTokens: 10, sessions: { keep: { client: 'claude', sessionId: 'keep', totalTokens: 10 } },
      modelThroughput: { model: { timedTokens: 10, timedOutputTokens: 5, timedDurationMs: 1000 } } },
    month: { totalTokens: 20, sessions: { keep: { client: 'claude', sessionId: 'month', totalTokens: 20 } } },
    allTime: { totalTokens: 30, projects: { keep: { label: 'x'.repeat(12000), tokens: 30, clients: { claude: 30 } } } },
    history: { daily: [{ date: '2026-11-09', tokens: 10, outputTokens: 5, tokenComponentsAvailable: true }],
      monthly: [], summary: { activeDaysComplete: true } }
  };
  const legacy = serializeSyncPayload(summary);
  const maxBytes = legacy.bytes + 128;
  summary.history.dailyTotals = Array.from({ length: 40 }, (_, i) => ({
    date: new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10), tokens: 10, cost: 0.01, activeTimeMs: 1000
  }));
  const original = structuredClone(summary);
  const result = serializeSyncPayload(summary, { maxBytes });
  assert.ok(result.bytes <= maxBytes);
  for (const name of ['today', 'month', 'allTime']) assert.deepEqual(result.payload[name], legacy.payload[name]);
  assert.deepEqual(result.payload.history.daily, legacy.payload.history.daily);
  assert.equal(result.payload.history.dailyTotals, undefined);
  assert.equal(result.payload.history.dailyTotalsOmitted, 40);
  assert.equal(result.payload.history.summary.activeDaysComplete, false);
  assert.deepEqual(summary, original);

  const reduced = serializeSyncPayload(summary, { maxBytes: 500 });
  assert.ok(reduced.bytes <= 500);
  assert.equal(reduced.payload.history.dailyTotals, undefined, 'later rebuilds must not restore omitted totals');
  assert.equal(reduced.payload.history.dailyTotalsOmitted, 40);
  assert.equal(reduced.payload.history.summary.activeDaysComplete, false);
  assert.equal(reduced.payload.allTimeProjectsOmitted, true, 'legacy reduction still applies when necessary');
});
