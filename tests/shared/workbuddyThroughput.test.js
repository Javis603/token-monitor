'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { collectUsageOnce } = require('../../src/shared/collector');
const { localDayKey } = require('../../src/shared/history');
const {
  createLiveTokenRateTracker,
  tokenBurnPerMinute,
  tokenRatePerSecond
} = require('../../src/electron/renderer/tokenRatePresentation');
const { localDate, localMs } = require('../helpers/localTime');

const SESSION_ID = 'wb-5x-session-1';
const MODEL = 'deepseek-v4.1-flash';
const NOW = localDate(2026, 12, 25, 12, 0, 0);

function writeWorkbuddyTranscript(home, records) {
  const dir = path.join(home, '.workbuddy', 'projects', 'demo-workspace');
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${SESSION_ID}.jsonl`);
  fs.writeFileSync(filePath, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
  return filePath;
}

function makeUntimedTokscaleScan({ input, output, messageCount, timestampMs }) {
  // Mirrors vendored tokscale 4.27.1 (8ec6738d) output for WorkBuddy 5.x
  // transcripts that carry providerData.rawUsage.model_calls[].duration_ms
  // without a type: "turn-metrics" record.
  return {
    groupBy: 'client,workspace,session,model',
    entries: [
      {
        client: 'workbuddy',
        sessionId: SESSION_ID,
        model: MODEL,
        input,
        output,
        cacheRead: 0,
        cacheWrite: 0,
        reasoning: 0,
        messageCount,
        cost: 0.05,
        performance: {
          totalDurationMs: 0,
          timedTokens: 0,
          timedOutputTokens: 0,
          timedReasoningTokens: 0,
          sampleCount: 0,
          tokenCoverage: 0
        }
      }
    ],
    sessions: [
      {
        client: 'workbuddy',
        sessionId: SESSION_ID,
        firstActiveMs: timestampMs,
        lastActiveMs: timestampMs
      }
    ]
  };
}

function baseCollectOptions(home, scanResult, extra = {}) {
  return {
    clients: 'workbuddy',
    allTimeSince: '2026-01-01',
    commandTimeoutMs: 5000,
    deviceId: 'workbuddy-throughput-test',
    agentVersion: 'test',
    homeDir: home,
    now: NOW,
    limitsEnabled: false,
    historyEnabled: false,
    codexLocalUsageEnabled: false,
    wslScanEnabled: false,
    collectWslUsage: async () => ({ bundle: { today: {}, month: {}, allTime: {} }, detected: [] }),
    runTokscale: async () => scanResult,
    ...extra
  };
}

test('WorkBuddy 5.x sessions populate timedDurationMs and modelThroughput from rawUsage.model_calls[].duration_ms', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-workbuddy-throughput-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const t0 = localMs(2026, 12, 25, 11, 29, 55);
  const t1 = localMs(2026, 12, 25, 11, 30, 0);
  writeWorkbuddyTranscript(home, [
    {
      type: 'message',
      role: 'user',
      timestamp: t0,
      sessionId: SESSION_ID,
      cwd: '/tmp/demo-workspace',
      content: [{ type: 'input_text', text: '<user_query>check latency</user_query>' }]
    },
    {
      id: 'call-1',
      type: 'function_call',
      name: 'Read',
      status: 'completed',
      timestamp: t1,
      sessionId: SESSION_ID,
      providerData: {
        messageId: 'm1',
        model: MODEL,
        rawUsage: {
          prompt_tokens: 119413,
          completion_tokens: 541,
          total_tokens: 119954,
          model_calls: [
            {
              attempt_no: 1,
              duration_ms: 4782,
              result: 'success',
              time_to_first_token_ms: 1983,
              finish_reason: 'tool_calls',
              model: MODEL,
              output_tokens: 541
            }
          ]
        }
      }
    },
    {
      type: 'message',
      role: 'assistant',
      status: 'completed',
      timestamp: t1 + 10,
      sessionId: SESSION_ID,
      providerData: { messageId: 'm1' },
      content: [{ type: 'output_text', text: 'Done.' }]
    }
  ]);

  const scan = makeUntimedTokscaleScan({
    input: 119413,
    output: 541,
    messageCount: 1,
    timestampMs: t1 + 10
  });
  const summary = await collectUsageOnce(baseCollectOptions(home, scan));

  assert.equal(summary.today.totalTokens, 119954);
  assert.equal(summary.today.outputTokens, 541);
  assert.equal(summary.today.timedDurationMs, 4782);
  assert.equal(summary.today.timedOutputTokens, 541);
  assert.equal(summary.today.timedTokens, 119954);

  const session = summary.today.sessions[`workbuddy:${SESSION_ID}`];
  assert.ok(session);
  assert.equal(session.timedDurationMs, 4782);
  assert.equal(session.timedOutputTokens, 541);
  assert.deepEqual(summary.today.modelThroughput[MODEL], {
    timedTokens: 119954,
    timedOutputTokens: 541,
    timedDurationMs: 4782
  });
});

test('WorkBuddy 5.x model_calls latency drives live TPM and tok/s rate updates', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-workbuddy-live-rate-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const t0 = localMs(2026, 12, 25, 11, 29, 55);
  const t1 = localMs(2026, 12, 25, 11, 30, 0);
  const t2 = localMs(2026, 12, 25, 11, 30, 5);
  const firstRecords = [
    {
      type: 'message',
      role: 'user',
      timestamp: t0,
      sessionId: SESSION_ID,
      cwd: '/tmp/demo-workspace',
      content: [{ type: 'input_text', text: '<user_query>turn 1</user_query>' }]
    },
    {
      id: 'call-1',
      type: 'function_call',
      name: 'Read',
      status: 'completed',
      timestamp: t1,
      sessionId: SESSION_ID,
      providerData: {
        messageId: 'm1',
        model: MODEL,
        rawUsage: {
          prompt_tokens: 119413,
          completion_tokens: 541,
          total_tokens: 119954,
          model_calls: [
            {
              attempt_no: 1,
              duration_ms: 4782,
              result: 'success',
              time_to_first_token_ms: 1983,
              finish_reason: 'tool_calls',
              model: MODEL,
              output_tokens: 541
            }
          ]
        }
      }
    }
  ];
  writeWorkbuddyTranscript(home, firstRecords);

  let anchor = null;
  const first = await collectUsageOnce(baseCollectOptions(
    home,
    makeUntimedTokscaleScan({ input: 119413, output: 541, messageCount: 1, timestampMs: t1 }),
    {
      onAnchorComputed(computed) {
        anchor = {
          dateKey: localDayKey(NOW),
          today: computed.windowsPeriods.today,
          month: computed.windowsPeriods.month,
          allTime: computed.windowsPeriods.allTime,
          todayPartitions: computed.todayPartitions
        };
      }
    }
  ));

  const secondRecords = [
    ...firstRecords,
    {
      type: 'message',
      role: 'assistant',
      status: 'completed',
      timestamp: t2,
      sessionId: SESSION_ID,
      providerData: {
        messageId: 'm2',
        model: MODEL,
        rawUsage: {
          prompt_tokens: 800,
          completion_tokens: 200,
          total_tokens: 1000,
          model_calls: [
            {
              attempt_no: 1,
              duration_ms: 2000,
              result: 'success',
              time_to_first_token_ms: 400,
              finish_reason: 'stop',
              model: MODEL,
              output_tokens: 200
            }
          ]
        }
      },
      content: [{ type: 'output_text', text: 'Answer' }]
    }
  ];
  writeWorkbuddyTranscript(home, secondRecords);

  const second = await collectUsageOnce(baseCollectOptions(
    home,
    makeUntimedTokscaleScan({ input: 120213, output: 741, messageCount: 2, timestampMs: t2 }),
    {
      todayOnlyAnchor: anchor,
      targetClients: 'workbuddy'
    }
  ));

  const tracker = createLiveTokenRateTracker();
  assert.equal(tracker.observe(first.today), null);
  const sample = tracker.observe(second.today);
  assert.ok(sample, 'expected a live token rate sample after second WorkBuddy turn');
  assert.equal(sample.timedDurationMs, 2000);
  assert.equal(sample.timedOutputTokens, 200);
  assert.equal(sample.timedTokens, 1000);
  assert.equal(sample.speed, tokenRatePerSecond({ timedOutputTokens: 200, timedDurationMs: 2000 }));
  assert.equal(sample.burn, tokenBurnPerMinute({ timedTokens: 1000, timedDurationMs: 2000 }));
});

test('WorkBuddy throughput enforces usageTokens status, messageId deduplication, and empty usage guard', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-workbuddy-dedup-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const t1 = localMs(2026, 12, 25, 11, 0, 0);
  writeWorkbuddyTranscript(home, [
    // Incomplete status must be ignored even with positive model_calls latency.
    {
      id: 'call-incomplete',
      type: 'function_call',
      name: 'Read',
      status: 'incomplete',
      timestamp: t1,
      sessionId: SESSION_ID,
      providerData: {
        messageId: 'm-incomplete',
        model: MODEL,
        rawUsage: {
          prompt_tokens: 500,
          completion_tokens: 50,
          total_tokens: 550,
          model_calls: [{ duration_ms: 9999, model: MODEL }]
        }
      }
    },
    // Empty selected usage object must not fall through to rawUsage.
    {
      id: 'call-empty-usage',
      type: 'function_call',
      name: 'Read',
      status: 'completed',
      timestamp: t1 + 10,
      sessionId: SESSION_ID,
      providerData: {
        messageId: 'm-empty',
        model: MODEL,
        usage: {},
        rawUsage: {
          prompt_tokens: 300,
          completion_tokens: 30,
          total_tokens: 330,
          model_calls: [{ duration_ms: 8888, model: MODEL }]
        }
      }
    },
    // Repeated messageId: largest usage wins; tie picks the latest record.
    {
      id: 'call-dup-1',
      type: 'function_call',
      name: 'Read',
      status: 'completed',
      timestamp: t1 + 20,
      sessionId: SESSION_ID,
      providerData: {
        messageId: 'm-dup',
        model: MODEL,
        rawUsage: {
          prompt_tokens: 100,
          completion_tokens: 20,
          total_tokens: 120,
          model_calls: [{ duration_ms: 1000, model: MODEL }]
        }
      }
    },
    {
      type: 'message',
      role: 'assistant',
      status: 'completed',
      timestamp: t1 + 30,
      sessionId: SESSION_ID,
      providerData: {
        messageId: 'm-dup',
        model: MODEL,
        rawUsage: {
          prompt_tokens: 100,
          completion_tokens: 20,
          total_tokens: 120,
          model_calls: [{ duration_ms: 1500, model: MODEL }]
        }
      }
    },
    {
      type: 'message',
      role: 'assistant',
      status: 'completed',
      timestamp: t1 + 40,
      sessionId: SESSION_ID,
      providerData: {
        messageId: 'm-dup',
        model: MODEL,
        rawUsage: {
          prompt_tokens: 90,
          completion_tokens: 10,
          total_tokens: 100,
          model_calls: [{ duration_ms: 5000, model: MODEL }]
        }
      }
    }
  ]);

  const summary = await collectUsageOnce(baseCollectOptions(
    home,
    makeUntimedTokscaleScan({ input: 100, output: 20, messageCount: 1, timestampMs: t1 + 30 })
  ));
  assert.equal(summary.today.timedDurationMs, 1500);
  assert.equal(summary.today.timedTokens, 120);
  assert.equal(summary.today.timedOutputTokens, 20);
});

test('WorkBuddy throughput preserves tokscale and turn-metrics precedence to avoid double counting', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-workbuddy-precedence-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const t1 = localMs(2026, 12, 25, 10, 0, 0);
  writeWorkbuddyTranscript(home, [
    {
      type: 'message',
      role: 'user',
      timestamp: t1,
      sessionId: SESSION_ID,
      content: [{ type: 'input_text', text: 'turn 1 with turn-metrics' }]
    },
    {
      id: 'call-1',
      type: 'function_call',
      name: 'Read',
      status: 'completed',
      timestamp: t1 + 100,
      sessionId: SESSION_ID,
      providerData: {
        messageId: 'm1',
        model: MODEL,
        rawUsage: {
          prompt_tokens: 100,
          completion_tokens: 50,
          total_tokens: 150,
          model_calls: [{ duration_ms: 3000, model: MODEL }]
        }
      }
    },
    {
      type: 'turn-metrics',
      durationMs: 3100,
      timestamp: t1 + 200,
      sessionId: SESSION_ID
    },
    {
      type: 'message',
      role: 'user',
      timestamp: t1 + 300,
      sessionId: SESSION_ID,
      content: [{ type: 'input_text', text: 'turn 2 without turn-metrics' }]
    },
    {
      id: 'call-2',
      type: 'function_call',
      name: 'Read',
      status: 'completed',
      timestamp: t1 + 400,
      sessionId: SESSION_ID,
      providerData: {
        messageId: 'm2',
        model: MODEL,
        rawUsage: {
          prompt_tokens: 200,
          completion_tokens: 80,
          total_tokens: 280,
          model_calls: [
            { duration_ms: 1200, model: MODEL },
            { duration_ms: 800, model: MODEL },
            { duration_ms: 0, model: MODEL },
            { duration_ms: -50, model: MODEL }
          ]
        }
      }
    },
    // Zero-duration turn-metrics must not suppress model_calls fallback.
    {
      type: 'turn-metrics',
      durationMs: 0,
      timestamp: t1 + 500,
      sessionId: SESSION_ID
    }
  ]);

  // When tokscale already returns totalDurationMs > 0, enrichment skips the row.
  const preTimed = makeUntimedTokscaleScan({ input: 300, output: 130, messageCount: 2, timestampMs: t1 + 400 });
  preTimed.entries[0].performance = {
    totalDurationMs: 3100,
    timedTokens: 150,
    timedOutputTokens: 50,
    timedReasoningTokens: 0,
    sampleCount: 1,
    tokenCoverage: 150 / 430
  };
  const preTimedSummary = await collectUsageOnce(baseCollectOptions(home, preTimed));
  assert.equal(preTimedSummary.today.timedDurationMs, 3100);
  assert.equal(preTimedSummary.today.timedTokens, 150);
  assert.equal(preTimedSummary.today.timedOutputTokens, 50);

  // When tokscale is untimed, turn 1 (turn-metrics > 0) stays excluded and turn 2 counts.
  const untimedSummary = await collectUsageOnce(baseCollectOptions(
    home,
    makeUntimedTokscaleScan({ input: 300, output: 130, messageCount: 2, timestampMs: t1 + 400 })
  ));
  assert.equal(untimedSummary.today.timedDurationMs, 2000);
  assert.equal(untimedSummary.today.timedTokens, 280);
  assert.equal(untimedSummary.today.timedOutputTokens, 80);
});

test('WorkBuddy throughput filters by date window across ~/.workbuddy-ai, models, and reasoning', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-workbuddy-windows-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const prevMonthTs = localMs(2026, 11, 20, 15, 0, 0);
  const yesterdayBeforeMidnight = localMs(2026, 12, 24, 23, 59, 59);
  const todayAfterMidnight = localMs(2026, 12, 25, 0, 0, 1);
  const todayLater = localMs(2026, 12, 25, 9, 0, 0);
  const secondModel = 'glm-5.3-flash';

  const dir = path.join(home, '.workbuddy-ai', 'projects', 'demo-workspace');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${SESSION_ID}.jsonl`), [
    // Previous month turn (allTime only).
    {
      type: 'message',
      role: 'assistant',
      status: 'completed',
      timestamp: prevMonthTs,
      sessionId: SESSION_ID,
      providerData: {
        messageId: 'm-nov',
        model: MODEL,
        rawUsage: {
          prompt_tokens: 100,
          completion_tokens: 20,
          model_calls: [{ duration_ms: 1000, model: MODEL }]
        }
      }
    },
    // Companion call before midnight, usage-bearing message after midnight -> counts in today!
    {
      id: 'call-midnight',
      type: 'function_call',
      name: 'Read',
      timestamp: yesterdayBeforeMidnight,
      sessionId: SESSION_ID,
      providerData: { messageId: 'm-today', model: MODEL }
    },
    {
      type: 'message',
      role: 'assistant',
      status: 'completed',
      timestamp: todayAfterMidnight,
      sessionId: SESSION_ID,
      providerData: {
        messageId: 'm-today',
        model: MODEL,
        rawUsage: {
          prompt_tokens: 200,
          completion_tokens: 40,
          completion_thinking_tokens: 10,
          model_calls: [{ duration_ms: 2500, model: MODEL }]
        }
      }
    },
    // Earlier this month turn on second model.
    {
      type: 'message',
      role: 'assistant',
      status: 'completed',
      timestamp: localMs(2026, 12, 10, 12, 0, 0),
      sessionId: SESSION_ID,
      providerData: {
        messageId: 'm-dec10',
        model: secondModel,
        rawUsage: {
          prompt_tokens: 300,
          completion_tokens: 50,
          model_calls: [{ duration_ms: 1500, model: secondModel }]
        }
      }
    },
    // Untimed turn today on second model (no model_calls -> excluded from timed counters).
    {
      type: 'message',
      role: 'assistant',
      status: 'completed',
      timestamp: todayLater,
      sessionId: SESSION_ID,
      providerData: {
        messageId: 'm-untimed',
        model: secondModel,
        rawUsage: {
          prompt_tokens: 400,
          completion_tokens: 60
        }
      }
    }
  ].map((record) => JSON.stringify(record)).join('\n') + '\n');

  const scanByFlag = async ({ flags }) => {
    if (flags.includes('--today')) {
      return {
        entries: [
          { client: 'workbuddy', sessionId: SESSION_ID, model: MODEL, input: 200, output: 40, reasoning: 10, cost: 0.01, performance: { totalDurationMs: 0 } },
          { client: 'workbuddy', sessionId: SESSION_ID, model: secondModel, input: 400, output: 60, reasoning: 0, cost: 0.01, performance: { totalDurationMs: 0 } }
        ]
      };
    }
    if (flags.includes('--month')) {
      return {
        entries: [
          { client: 'workbuddy', sessionId: SESSION_ID, model: MODEL, input: 200, output: 40, reasoning: 10, cost: 0.01, performance: { totalDurationMs: 0 } },
          { client: 'workbuddy', sessionId: SESSION_ID, model: secondModel, input: 700, output: 110, reasoning: 0, cost: 0.02, performance: { totalDurationMs: 0 } }
        ]
      };
    }
    return {
      entries: [
        { client: 'workbuddy', sessionId: SESSION_ID, model: MODEL, input: 300, output: 60, reasoning: 10, cost: 0.02, performance: { totalDurationMs: 0 } },
        { client: 'workbuddy', sessionId: SESSION_ID, model: secondModel, input: 700, output: 110, reasoning: 0, cost: 0.02, performance: { totalDurationMs: 0 } }
      ]
    };
  };

  const summary = await collectUsageOnce(baseCollectOptions(home, null, { runTokscale: scanByFlag }));

  assert.equal(summary.today.timedDurationMs, 2500);
  assert.equal(summary.today.timedTokens, 250);
  assert.equal(summary.today.timedOutputTokens, 50);
  assert.deepEqual(summary.today.modelThroughput[MODEL], {
    timedTokens: 250,
    timedOutputTokens: 50,
    timedDurationMs: 2500
  });
  assert.equal(summary.today.modelThroughput[secondModel], undefined);

  assert.equal(summary.month.timedDurationMs, 4000);
  assert.equal(summary.month.timedTokens, 600);
  assert.equal(summary.month.timedOutputTokens, 100);
  assert.deepEqual(summary.month.modelThroughput[secondModel], {
    timedTokens: 350,
    timedOutputTokens: 50,
    timedDurationMs: 1500
  });

  assert.equal(summary.allTime.timedDurationMs, 5000);
  assert.equal(summary.allTime.timedTokens, 720);
  assert.equal(summary.allTime.timedOutputTokens, 120);
});

test('WorkBuddy throughput caches unchanged files and avoids double counting duplicate workspace rows', async (t) => {
  const { enrichWorkbuddyThroughput } = require('../../src/shared/providers/workbuddy/throughput');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-workbuddy-cache-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const t1 = localMs(2026, 12, 25, 11, 0, 0);
  const filePath = writeWorkbuddyTranscript(home, [
    {
      id: 'call-1',
      type: 'function_call',
      name: 'Read',
      status: 'completed',
      timestamp: t1,
      sessionId: SESSION_ID,
      providerData: {
        messageId: 'm1',
        model: MODEL,
        rawUsage: {
          prompt_tokens: 100,
          completion_tokens: 20,
          model_calls: [{ duration_ms: 1234, model: MODEL }]
        }
      }
    }
  ]);

  let opens = 0;
  const countingFs = {
    ...fs,
    openSync: (...args) => {
      opens += 1;
      return fs.openSync(...args);
    }
  };
  const cache = new Map();
  const scan = {
    entries: [
      { client: 'workbuddy', workspaceKey: 'w1', sessionId: SESSION_ID, model: MODEL, input: 100, output: 20, performance: { totalDurationMs: 0 } },
      { client: 'workbuddy', workspaceKey: 'w2', sessionId: SESSION_ID, model: MODEL, input: 0, output: 0, performance: { totalDurationMs: 0 } }
    ]
  };
  const dayKey = localDayKey(NOW);

  const first = enrichWorkbuddyThroughput(scan, { since: dayKey, until: dayKey, homeDir: home, fs: countingFs, cache });
  const second = enrichWorkbuddyThroughput(scan, { since: dayKey, until: dayKey, homeDir: home, fs: countingFs, cache });
  assert.equal(opens, 1);
  assert.equal(first.entries[0].performance.totalDurationMs, 1234);
  assert.equal(first.entries[1].performance.totalDurationMs, 0);
  assert.equal(second.entries[0].performance.totalDurationMs, 1234);

  fs.appendFileSync(filePath, JSON.stringify({
    type: 'message',
    role: 'assistant',
    status: 'completed',
    timestamp: t1 + 1000,
    sessionId: SESSION_ID,
    providerData: {
      messageId: 'm2',
      model: MODEL,
      rawUsage: {
        prompt_tokens: 50,
        completion_tokens: 10,
        model_calls: [{ duration_ms: 500, model: MODEL }]
      }
    }
  }) + '\n');

  const third = enrichWorkbuddyThroughput(scan, { since: dayKey, until: dayKey, homeDir: home, fs: countingFs, cache });
  assert.equal(opens, 2);
  assert.equal(third.entries[0].performance.totalDurationMs, 1734);
  assert.equal(third.entries[0].performance.timedTokens, 180);
  assert.equal(third.entries[0].performance.timedOutputTokens, 30);
});

test('WorkBuddy throughput distributes across multiple positive-output workspace rows without clamping', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-workbuddy-multi-ws-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const t1 = localMs(2026, 12, 25, 11, 0, 0);
  writeWorkbuddyTranscript(home, [
    {
      type: 'message',
      role: 'assistant',
      status: 'completed',
      timestamp: t1,
      sessionId: SESSION_ID,
      providerData: {
        messageId: 'm1',
        model: MODEL,
        rawUsage: {
          prompt_tokens: 100,
          completion_tokens: 40,
          completion_thinking_tokens: 20,
          model_calls: [{ duration_ms: 2000, model: MODEL }]
        }
      }
    },
    {
      type: 'message',
      role: 'assistant',
      status: 'completed',
      timestamp: t1 + 5000,
      sessionId: SESSION_ID,
      providerData: {
        messageId: 'm2',
        model: MODEL,
        rawUsage: {
          prompt_tokens: 100,
          completion_tokens: 40,
          completion_thinking_tokens: 0,
          model_calls: [{ duration_ms: 3000, model: MODEL }]
        }
      }
    }
  ]);

  const scan = {
    groupBy: 'client,workspace,session,model',
    entries: [
      {
        client: 'workbuddy',
        workspaceKey: 'ws-a',
        sessionId: SESSION_ID,
        model: MODEL,
        input: 100,
        output: 40,
        reasoning: 20,
        messageCount: 1,
        cost: 0.01,
        performance: { totalDurationMs: 0 }
      },
      {
        client: 'workbuddy',
        workspaceKey: 'ws-b',
        sessionId: SESSION_ID,
        model: MODEL,
        input: 100,
        output: 40,
        reasoning: 0,
        messageCount: 1,
        cost: 0.01,
        performance: { totalDurationMs: 0 }
      }
    ],
    sessions: [
      { client: 'workbuddy', sessionId: SESSION_ID, firstActiveMs: t1, lastActiveMs: t1 + 5000 }
    ]
  };

  const summary = await collectUsageOnce(baseCollectOptions(home, scan));
  assert.equal(summary.today.timedDurationMs, 5000);
  assert.equal(summary.today.timedOutputTokens, 100);
  assert.equal(summary.today.timedTokens, 300);
  assert.equal(summary.today.sessions[`workbuddy:${SESSION_ID}`].timedOutputTokens, 100);
  assert.equal(summary.today.sessions[`workbuddy:${SESSION_ID}`].timedDurationMs, 5000);
  assert.deepEqual(summary.today.modelThroughput[MODEL], {
    timedTokens: 300,
    timedOutputTokens: 100,
    timedDurationMs: 5000
  });
  assert.equal(tokenRatePerSecond(summary.today), 20);
  assert.equal(tokenRatePerSecond(summary.today.modelThroughput[MODEL]), 20);
});

test('WorkBuddy throughput keeps positive durationMs on equal-token messageId ties without model_calls', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-workbuddy-tie-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const t1 = localMs(2026, 12, 25, 11, 0, 0);
  writeWorkbuddyTranscript(home, [
    {
      id: 'call-tie-1',
      type: 'function_call',
      name: 'Read',
      status: 'completed',
      timestamp: t1,
      sessionId: SESSION_ID,
      providerData: {
        messageId: 'm-tie',
        model: MODEL,
        rawUsage: {
          prompt_tokens: 100,
          completion_tokens: 25,
          total_tokens: 125,
          model_calls: [{ duration_ms: 2345, model: MODEL }]
        }
      }
    },
    {
      type: 'message',
      role: 'assistant',
      status: 'completed',
      timestamp: t1 + 100,
      sessionId: SESSION_ID,
      providerData: {
        messageId: 'm-tie',
        model: MODEL,
        rawUsage: {
          prompt_tokens: 100,
          completion_tokens: 25,
          total_tokens: 125
        }
      }
    }
  ]);

  const summary = await collectUsageOnce(baseCollectOptions(
    home,
    makeUntimedTokscaleScan({ input: 100, output: 25, messageCount: 1, timestampMs: t1 + 100 })
  ));
  assert.equal(summary.today.timedDurationMs, 2345);
  assert.equal(summary.today.timedTokens, 125);
  assert.equal(summary.today.timedOutputTokens, 25);
});

test('WorkBuddy throughput reuses per-tick discovery cache and bounds subagent walks across windows', async (t) => {
  const { enrichWorkbuddyThroughput } = require('../../src/shared/providers/workbuddy/throughput');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-workbuddy-tick-cache-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const t1 = localMs(2026, 12, 25, 11, 30, 0);
  writeWorkbuddyTranscript(home, [
    {
      type: 'message',
      role: 'assistant',
      status: 'completed',
      timestamp: t1,
      sessionId: SESSION_ID,
      providerData: {
        messageId: 'm1',
        model: MODEL,
        rawUsage: { prompt_tokens: 100, completion_tokens: 20, model_calls: [{ duration_ms: 1000, model: MODEL }] }
      }
    }
  ]);

  const subDir = path.join(home, '.workbuddy', 'projects', 'demo-workspace', SESSION_ID, 'subagents');
  fs.mkdirSync(subDir, { recursive: true });
  const oldSubId = 'wb-sub-old';
  const oldSubFile = path.join(subDir, 'agent-old.jsonl');
  fs.writeFileSync(oldSubFile, JSON.stringify({
    type: 'message',
    role: 'assistant',
    status: 'completed',
    timestamp: NOW.getTime() - 2 * 60 * 60 * 1000,
    sessionId: oldSubId,
    providerData: {
      messageId: 'sm-old',
      model: MODEL,
      rawUsage: { prompt_tokens: 50, completion_tokens: 10, model_calls: [{ duration_ms: 9999, model: MODEL }] }
    }
  }) + '\n');
  const oldTime = new Date(NOW.getTime() - 2 * 60 * 60 * 1000);
  fs.utimesSync(oldSubFile, oldTime, oldTime);

  const liveSubId = 'wb-sub-live';
  const liveSubFile = path.join(subDir, 'agent-live.jsonl');
  fs.writeFileSync(liveSubFile, JSON.stringify({
    type: 'message',
    role: 'assistant',
    status: 'completed',
    timestamp: NOW.getTime() - 60 * 1000,
    sessionId: liveSubId,
    providerData: {
      messageId: 'sm-live',
      model: MODEL,
      rawUsage: { prompt_tokens: 80, completion_tokens: 15, model_calls: [{ duration_ms: 1500, model: MODEL }] }
    }
  }) + '\n');
  const liveTime = new Date(NOW.getTime() - 60 * 1000);
  fs.utimesSync(liveSubFile, liveTime, liveTime);

  let readdirCalls = 0;
  let statCalls = 0;
  const openedFiles = [];
  const countingFs = {
    ...fs,
    readdirSync: (...args) => {
      readdirCalls += 1;
      return fs.readdirSync(...args);
    },
    statSync: (...args) => {
      statCalls += 1;
      return fs.statSync(...args);
    },
    openSync: (file, ...rest) => {
      openedFiles.push(String(file));
      return fs.openSync(file, ...rest);
    }
  };

  const tickCache = new Map();
  const subagentCache = new Map();
  const fileCache = new Map();
  const dayKey = localDayKey(NOW);
  const scan = {
    entries: [
      { client: 'workbuddy', sessionId: SESSION_ID, model: MODEL, input: 100, output: 20, performance: { totalDurationMs: 0 } },
      { client: 'workbuddy', sessionId: liveSubId, model: MODEL, input: 80, output: 15, performance: { totalDurationMs: 0 } },
      { client: 'workbuddy', sessionId: 'wb-deleted-old', model: MODEL, input: 50, output: 10, performance: { totalDurationMs: 0 } }
    ],
    sessions: [
      { client: 'workbuddy', sessionId: SESSION_ID, lastActiveMs: t1 },
      { client: 'workbuddy', sessionId: liveSubId, lastActiveMs: NOW.getTime() - 60 * 1000 },
      { client: 'workbuddy', sessionId: 'wb-deleted-old', lastActiveMs: NOW.getTime() - 2 * 60 * 60 * 1000 }
    ]
  };

  const windows = [
    { since: dayKey, until: dayKey },
    { since: '2026-12-01', until: dayKey },
    { since: '2026-01-01', until: '' },
    { since: '2026-12-24', until: '2026-12-24' },
    { since: '2026-12-23', until: '2026-12-23' }
  ];
  let firstEnriched;
  for (const win of windows) {
    const out = enrichWorkbuddyThroughput(scan, {
      ...win,
      homeDir: home,
      now: NOW.getTime(),
      fs: countingFs,
      cache: fileCache,
      subagentCache,
      tickCache
    });
    if (!firstEnriched) firstEnriched = out;
  }

  assert.equal(firstEnriched.entries[0].performance.totalDurationMs, 1000);
  assert.equal(firstEnriched.entries[1].performance.totalDurationMs, 1500);
  assert.equal(firstEnriched.entries[2].performance.totalDurationMs, 0);
  assert.equal(openedFiles.some((file) => file.endsWith('agent-old.jsonl')), false, 'must not open historical subagent outside running window');
  const firstPassReaddirs = readdirCalls;
  const firstPassStats = statCalls;

  // Running 5 more windows against the same tickCache must not re-walk or re-stat.
  for (const win of windows) {
    enrichWorkbuddyThroughput(scan, {
      ...win,
      homeDir: home,
      now: NOW.getTime(),
      fs: countingFs,
      cache: fileCache,
      subagentCache,
      tickCache
    });
  }
  assert.equal(readdirCalls, firstPassReaddirs);
  assert.equal(statCalls, firstPassStats);

  // Also verify collectUsageOnce wires tickCache across --window full scans.
  const winReports = {
    today: { entries: [{ client: 'workbuddy', sessionId: SESSION_ID, model: MODEL, input: 100, output: 20, performance: { totalDurationMs: 0 } }] },
    month: { entries: [{ client: 'workbuddy', sessionId: SESSION_ID, model: MODEL, input: 100, output: 20, performance: { totalDurationMs: 0 } }] },
    allTime: { entries: [{ client: 'workbuddy', sessionId: SESSION_ID, model: MODEL, input: 100, output: 20, performance: { totalDurationMs: 0 } }] },
    d20261224: { entries: [{ client: 'workbuddy', sessionId: SESSION_ID, model: MODEL, input: 100, output: 20, performance: { totalDurationMs: 0 } }] }
  };
  const windowedSummary = await collectUsageOnce(baseCollectOptions(home, null, {
    runTokscale: undefined,
    runTokscaleWindows: async () => winReports
  }));
  assert.equal(windowedSummary.today.timedDurationMs, 1000);
});

test('WorkBuddy throughput isolates WSL --home scans from host transcripts and customScanPaths', async (t) => {
  const { extractUsageFromTokscale } = require('../../src/shared/usage');
  const hostHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-workbuddy-host-'));
  const wslHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-workbuddy-wsl-'));
  const customDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-workbuddy-custom-'));
  t.after(() => {
    fs.rmSync(hostHome, { recursive: true, force: true });
    fs.rmSync(wslHome, { recursive: true, force: true });
    fs.rmSync(customDir, { recursive: true, force: true });
  });

  const t1 = localMs(2026, 12, 25, 11, 0, 0);
  const wslOnlySession = 'wb-wsl-only-1';
  const writeSession = (root, sessionId, durationMs, output) => {
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, `${sessionId}.jsonl`), JSON.stringify({
      type: 'message',
      role: 'assistant',
      status: 'completed',
      timestamp: t1,
      sessionId,
      providerData: {
        messageId: 'm1',
        model: MODEL,
        rawUsage: { prompt_tokens: 100, completion_tokens: output, model_calls: [{ duration_ms: durationMs, model: MODEL }] }
      }
    }) + '\n');
  };

  // Same sessionId in host and WSL with different durations.
  writeSession(path.join(hostHome, '.workbuddy', 'projects', 'ws'), SESSION_ID, 9000, 20);
  writeSession(path.join(wslHome, '.workbuddy', 'projects', 'ws'), SESSION_ID, 1200, 20);
  // WSL-only session exists in host customScanPaths, but NOT in wslHome.
  writeSession(customDir, wslOnlySession, 7777, 30);

  const summary = await collectUsageOnce(baseCollectOptions(hostHome, null, {
    wslScanEnabled: true,
    customScanPaths: { workbuddy: [customDir] },
    runTokscale: async ({ flags }) => {
      if (flags.includes('--home')) {
        return {
          entries: [
            { client: 'workbuddy', sessionId: SESSION_ID, model: MODEL, input: 100, output: 20, performance: { totalDurationMs: 0 } },
            { client: 'workbuddy', sessionId: wslOnlySession, model: MODEL, input: 100, output: 30, performance: { totalDurationMs: 0 } }
          ]
        };
      }
      return {
        entries: [
          { client: 'workbuddy', sessionId: SESSION_ID, model: MODEL, input: 100, output: 20, performance: { totalDurationMs: 0 } }
        ]
      };
    },
    collectWslUsage: async ({ runTokscale }) => {
      const todayJson = await runTokscale({ clients: 'workbuddy', flags: ['--today', '--home', wslHome] });
      const monthJson = await runTokscale({ clients: 'workbuddy', flags: ['--month', '--home', wslHome] });
      const allTimeJson = await runTokscale({ clients: 'workbuddy', flags: ['--since', '2026-01-01', '--home', wslHome] });
      return {
        bundle: {
          today: extractUsageFromTokscale(todayJson),
          month: extractUsageFromTokscale(monthJson),
          allTime: extractUsageFromTokscale(allTimeJson)
        },
        detected: ['workbuddy']
      };
    }
  }));

  // Host contributes 9000ms + WSL contributes 1200ms (NOT 9000 + 9000 + 7777).
  assert.equal(summary.today.timedDurationMs, 10200);
  assert.equal(summary.today.timedOutputTokens, 40);
  assert.equal(summary.today.sessions[`workbuddy:${wslOnlySession}`].timedDurationMs, 0);
});

test('WorkBuddy throughput honors deps.fs for discovery and platform for customScanPaths', () => {
  const { enrichWorkbuddyThroughput, workbuddyProjectsRoots } = require('../../src/shared/providers/workbuddy/throughput');
  const winRoots = workbuddyProjectsRoots({
    homeDir: 'C:\\Users\\dev',
    platform: 'win32',
    customScanPaths: {
      workbuddy: ['D:\\WorkBuddy\\Projects', 'd:\\workbuddy\\projects']
    }
  });
  assert.equal(winRoots.filter((dir) => dir.toLowerCase() === 'd:\\workbuddy\\projects').length, 1);

  const fakeFile = path.join('/virtual-home', '.workbuddy', 'projects', 'ws', `${SESSION_ID}.jsonl`);
  const payload = Buffer.from(JSON.stringify({
    type: 'message',
    role: 'assistant',
    status: 'completed',
    timestamp: localMs(2026, 12, 25, 11, 0, 0),
    sessionId: SESSION_ID,
    providerData: {
      messageId: 'm-vfs',
      model: MODEL,
      rawUsage: { prompt_tokens: 100, completion_tokens: 20, model_calls: [{ duration_ms: 456, model: MODEL }] }
    }
  }) + '\n');
  let usedReaddir = false;
  const fakeDirent = (name, dir) => ({ name, isDirectory: () => dir, isFile: () => !dir });
  const virtualFs = {
    readdirSync: (dir) => {
      usedReaddir = true;
      if (dir === path.join('/virtual-home', '.workbuddy', 'projects')) return [fakeDirent('ws', true)];
      if (dir === path.join('/virtual-home', '.workbuddy', 'projects', 'ws')) return [fakeDirent(`${SESSION_ID}.jsonl`, false)];
      throw new Error('ENOENT');
    },
    statSync: (target) => {
      if (target === fakeFile) return { dev: 1, ino: 2, size: payload.length, mtimeMs: 1234 };
      throw new Error('ENOENT');
    },
    openSync: () => 42,
    readSync: (_fd, buffer, offset, length, position) => {
      const copied = payload.copy(buffer, offset, position, Math.min(payload.length, position + length));
      return copied;
    },
    closeSync: () => {}
  };
  const dayKey = localDayKey(NOW);
  const out = enrichWorkbuddyThroughput(
    { entries: [{ client: 'workbuddy', sessionId: SESSION_ID, model: MODEL, input: 100, output: 20, performance: { totalDurationMs: 0 } }] },
    { since: dayKey, until: dayKey, homeDir: '/virtual-home', fs: virtualFs, cache: new Map(), tickCache: new Map() }
  );
  assert.equal(usedReaddir, true);
  assert.equal(out.entries[0].performance.totalDurationMs, 456);
});
