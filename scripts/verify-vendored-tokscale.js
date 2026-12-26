'use strict';

// Integration gate for the Tokscale binary Token Monitor will ship. Listing a
// client or checking `--version` cannot prove its JSON token-bucket semantics.
// Run DSH and registered client sessions through the selected binary, then
// check the fields Token Monitor consumes. These fixtures test the binary-to-
// Token-Monitor contract, regardless of where each parser was implemented.
//
// Fixture values are the vendor pair upstream's own dsh.rs test module cites
// (reasoning_tokens_do_not_inflate_the_additive_output_bucket): raw
// outputTokens 25 with reasoningTokens 23 must report output 2 (25 - 23), not
// 25 — otherwise reasoning tokens get billed twice, once inside "output" and
// once as "reasoning". Same fixture as tokscale's own
// test_dsh_zstd_transcript_counts_identically_cold_and_warm_cache.
//
// This checks DSH and registered client parsing semantics. Whether every DEFAULT_CLIENTS
// entry is a client the vendored binary recognizes at all is a separate,
// generic concern — see verify-vendored-tokscale-clients.js.
//
// mode "override" (the default): verify the pinned fork build installed by
// ensure-vendored-tokscale.js. mode "upstream": verify the npm-installed binary
// instead. Both must preserve the same output contract when changing sources.
//
// The child process must be hermetic: without pinning HOME/XDG_*/config dirs
// and clearing scan-path env vars, a run on a machine (or CI runner) that
// happens to have its own tokscale config, DSH_HOME, or TOKSCALE_EXTRA_DIRS
// set could read real data instead of the fixture and pass or fail for the
// wrong reason, or hit the network for pricing and flake on a slow/blocked
// runner. This mirrors tokscale's own cmd_with_home()/prime_pricing_cache()
// in crates/tokscale-cli/tests/cli_tests.rs — same guarantees, ported to JS.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { loadManifest, manifestMode, resolveManifestEntry, resolveTargetBinPath } = require('./vendoredTokscale');
const { extractUsageFromTokscale } = require('../src/shared/usage');

const FIXTURE_CLIENT = 'dsh';
const FIXTURE_SESSION_ID = '96cf59c9-b347-48b9-b234-a5200913ad05';
const FIXTURE_WORKSPACE_DIR = '-tmp-dsh-workspace';
const FIXTURE_LINES = [
  '{"type":"session","version":0,"id":"96cf59c9-b347-48b9-b234-a5200913ad05","createdAt":1783352134832,"cwd":"/tmp/dsh-workspace","delegationDepth":0}',
  '{"type":"assistant/message","seq":39,"time":1785730448979,"data":{"turn":1,"message":{"id":"7ac2e3d7-d558-4b24-b71e-40fc2f42216d","source":{"kind":"model","provider":"deepseek","model":"deepseek-reasoner"}},"usage":{"inputTokens":2885,"outputTokens":25,"cacheReadTokens":0,"reasoningTokens":23}}}'
];
const EXPECTED = { client: FIXTURE_CLIENT, model: 'deepseek-reasoner', input: 2885, output: 2, reasoning: 23, cacheRead: 0 };
const MUSE_SESSION_ID = 'b1111111-2222-4333-8444-555555555555';
const MUSE_MODEL = 'muse-spark-1.3-contributor';
const FX_SESSION_ID = 'fxsess-0001-aaaa-bbbb-ccccdddddddd';
// Qoder CN session ids embed a hash of the transcript path, and the fixture
// home is a fresh temp dir, so its sessions are matched by pattern.
const QODER_CN_SESSION_ID = /^qodercn:qodercn:jsonl:[0-9a-f]{12}:qsess-1$/;
const MCODE_SESSION_ID = 'mvs_0123456789abcdef0123456789abcdef';
const DSH_MODEL_CONTRACT_CASES = Object.freeze([
  { responseModel: 'keepalive', sourceModel: 'deepseek-reasoner', expectedModel: 'deepseek-reasoner' },
  { responseModel: '  KeEpAlIvE  ', sourceModel: 'deepseek-reasoner', expectedModel: 'deepseek-reasoner' },
  { responseModel: 'keepalive', sourceModel: '', headerModel: 'deepseek-reasoner', expectedModel: 'deepseek-reasoner' },
  { responseModel: 'glm-5.3', sourceModel: 'glm-5.2', expectedModel: 'glm-5.3' },
  { responseModel: 'keepalive-v2', sourceModel: 'glm-5.2', expectedModel: 'keepalive-v2' },
  { responseModel: '', sourceModel: 'keepalive', expectedModel: 'keepalive' }
]);
// Every Tokscale-parsed client added after the legacy baseline in
// tests/shared/tokscaleTokenContracts.test.js needs a case here. That test
// makes a new catalog id fail locally until its real binary output and Token
// Monitor normalization are both exercised by this release gate.
const TOKEN_CONTRACT_CASES = Object.freeze([
  {
    client: 'raven',
    expectedRow: { model: 'gpt-5', input: 100, output: 45, cacheRead: 20, cacheWrite: 10, reasoning: 5, cost: 0.25 },
    hasExplicitTotal: false,
    expectedPeriod: { totalTokens: 180, clientTokens: 180, clientOutputTokens: 50 },
    expectedSession: { id: 'raven-contract', totalTokens: 180, outputTokens: 50, reasoningTokens: 5 },
    writeFixture(home) {
      const dir = path.join(home, '.raven', 'telemetry');
      fs.mkdirSync(dir, { recursive: true });
      const row = {
        schema_version: 2, ts: '2026-10-10T08:00:01Z', model: 'gpt-5',
        session_key: 'raven-contract', root_session_key: 'raven-contract',
        finish_reason: 'stop', input_tokens: 100, output_tokens: 50,
        cache_read_tokens: 20, cache_write_tokens: 10, reasoning_tokens: 5, cost_usd: 0.25
      };
      const delegatedCopy = { ...row, session_key: 'raven-contract:subagent:copied', finish_reason: null };
      fs.writeFileSync(path.join(dir, 'usage-2026-10-10.jsonl'),
        [row, delegatedCopy].map(record => JSON.stringify(record) + '\n').join(''));
    }
  },
  {
    client: 'augment',
    expectedRow: { model: 'claude-opus-4-8', input: 100, output: 50, cacheRead: 20, cacheWrite: 10, reasoning: 0 },
    hasExplicitTotal: false,
    expectedPeriod: { totalTokens: 180, clientTokens: 180, clientOutputTokens: 50 },
    expectedSession: { id: 'augment-contract', totalTokens: 180, outputTokens: 50, reasoningTokens: 0 },
    writeFixture(home) {
      const dir = path.join(home, '.augment', 'sessions');
      fs.mkdirSync(dir, { recursive: true });
      const turn = {
        completed: true, finishedAt: '2026-10-10T08:00:01Z', sequenceId: 1,
        exchange: {
          model_id: 'claude-opus-4-8',
          response_nodes: [
            { token_usage: { input_tokens: 50, output_tokens: 25 } },
            { token_usage: {
              input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 20, cache_creation_input_tokens: 10
            } }
          ]
        }
      };
      fs.writeFileSync(path.join(dir, 'augment-contract.json'), JSON.stringify({
        sessionId: 'augment-contract',
        chatHistory: [turn, { ...turn, completed: false, sequenceId: 2 }]
      }));
    }
  },
  {
    client: 'junie',
    expectedRow: { model: 'gpt-5', input: 100, output: 50, cacheRead: 20, cacheWrite: 10, reasoning: 5 },
    hasExplicitTotal: false,
    expectedPeriod: { totalTokens: 185, clientTokens: 185, clientOutputTokens: 55 },
    expectedSession: { id: 'junie-contract', totalTokens: 185, outputTokens: 55, reasoningTokens: 5 },
    writeFixture(home) {
      const dir = path.join(home, '.junie', 'sessions', 'junie-contract');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'events.jsonl'), JSON.stringify({
        timestampMs: 1791619201000,
        event: { agentEvent: { kind: 'LlmResponseMetadataEvent', modelUsage: [{
          model: 'gpt-5', inputTokens: 100, outputTokens: 50, cacheInputTokens: 20, cacheCreateTokens: 10, reasoningTokens: 5, time: 50
        }] } }
      }) + '\n');
    }
  },
  {
    client: 'opencodereview',
    expectedRow: { model: 'gpt-4o', input: 100, output: 50, cacheRead: 20, cacheWrite: 10, reasoning: 0 },
    hasExplicitTotal: false,
    expectedPeriod: { totalTokens: 180, clientTokens: 180, clientOutputTokens: 50 },
    expectedSession: { id: 'review-contract', totalTokens: 180, outputTokens: 50, reasoningTokens: 0 },
    writeFixture(home) {
      const dir = path.join(home, '.opencodereview', 'sessions', 'project');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'review-contract.jsonl'), JSON.stringify({
        type: 'llm_response', sessionId: 'review-contract', model: 'gpt-4o',
        timestamp: '2026-10-10T08:00:01Z', duration_ms: 50,
        usage: { prompt_tokens: 100, completion_tokens: 50, cache_read_tokens: 20, cache_write_tokens: 10 }
      }) + '\n');
    }
  },
  {
    client: 'gemini',
    // 20 input - 5 cached + 4 tool = 19; thoughts stay out of output.
    expectedRow: { model: 'gemini-3.1-pro-preview', input: 19, output: 2, cacheRead: 5, cacheWrite: 0, reasoning: 3 },
    hasExplicitTotal: false,
    expectedPeriod: { totalTokens: 29, clientTokens: 29, clientOutputTokens: 5 },
    expectedSession: { id: 'session-gemini-contract', totalTokens: 29, outputTokens: 5, reasoningTokens: 3 },
    writeFixture(home) {
      const dir = path.join(home, '.gemini', 'tmp', 'contract', 'chats');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'session-gemini-contract.json'), JSON.stringify({
        type: 'gemini',
        model: 'gemini-3.1-pro-preview',
        tokens: { input: 20, output: 2, cached: 5, thoughts: 3, tool: 4, total: 29 }
      }));
    }
  },
  {
    client: 'prime-agent',
    expectedRow: { sessionId: 'prime-contract', model: 'claude-sonnet-4-5', input: 1000, output: 400, cacheRead: 200, cacheWrite: 50, reasoning: 0 },
    additionalRows: [{ sessionId: 'prime-child-contract', model: 'claude-sonnet-4-5', input: 40, output: 12, cacheRead: 8, cacheWrite: 0, reasoning: 0 }],
    hasExplicitTotal: false,
    expectedPeriod: { totalTokens: 1710, clientTokens: 1710, clientOutputTokens: 412 },
    expectedSession: { id: 'prime-contract', totalTokens: 1650, outputTokens: 400, reasoningTokens: 0 },
    writeFixture(home) {
      const dir = path.join(home, '.prime', 'agent', 'sessions');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'root.jsonl'), [
        { type: 'session', version: 3, id: 'prime-contract', timestamp: '2026-10-10T08:00:00Z', cwd: '/tmp/prime-contract' },
        { type: 'message', id: 'reply', timestamp: '2026-10-10T08:01:00Z', message: {
          role: 'assistant', provider: 'anthropic', model: 'claude-sonnet-4-5',
          usage: { input: 1000, output: 400, cacheRead: 200, cacheWrite: 50, totalTokens: 1650 }
        } }
      ].map((row) => JSON.stringify(row)).join('\n') + '\n');
      const childDir = path.join(home, '.prime', 'agent', 'session-artifacts', 'prime-contract', 'sub-deadbeef');
      fs.mkdirSync(childDir, { recursive: true });
      fs.writeFileSync(path.join(childDir, 'child.jsonl'), [
        { type: 'session', version: 3, id: 'prime-child-contract', timestamp: '2026-10-10T08:00:00Z', cwd: '/tmp/prime-contract', parentSession: path.join(dir, 'root.jsonl'), rlmDepth: 1 },
        { type: 'message', id: 'child-reply', timestamp: '2026-10-10T08:02:00Z', message: {
          role: 'assistant', provider: 'anthropic', model: 'claude-sonnet-4-5',
          usage: { input: 40, output: 12, cacheRead: 8, cacheWrite: 0, totalTokens: 60 }
        } }
      ].map((row) => JSON.stringify(row)).join('\n') + '\n');
    }
  },
  {
    client: 'jcode',
    expectedRow: { model: 'claude-sonnet-4-5', input: 1000, output: 400, cacheRead: 200, cacheWrite: 50, reasoning: 150 },
    hasExplicitTotal: false,
    expectedPeriod: { totalTokens: 1800, clientTokens: 1800, clientOutputTokens: 550 },
    expectedSession: { id: 'jcode-contract', totalTokens: 1800, outputTokens: 550, reasoningTokens: 150 },
    writeFixture(home) {
      const dir = path.join(home, '.jcode', 'sessions');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'session_contract.json'), JSON.stringify({
        id: 'jcode-contract', provider_key: 'anthropic', model: 'claude-sonnet-4-5', working_dir: '/tmp/jcode-contract',
        messages: [{ id: 'reply', role: 'assistant', timestamp: '2026-10-10T08:01:00Z', token_usage: {
          input_tokens: 600, output_tokens: 200, cache_read_input_tokens: 100, cache_creation_input_tokens: 20, reasoning_output_tokens: 100
        } }]
      }));
      fs.writeFileSync(path.join(dir, 'session_contract.journal.jsonl'), JSON.stringify({
        append_messages: [{ id: 'journal-reply', role: 'assistant', timestamp: '2026-10-10T08:02:00Z', token_usage: {
          input_tokens: 400, output_tokens: 200, cache_read_input_tokens: 100, cache_creation_input_tokens: 30, reasoning_output_tokens: 50
        } }]
      }) + '\n');
    }
  },
  {
    client: 'mistral',
    scanClient: 'vibe',
    // Cached prompt tokens are already included in session_prompt_tokens.
    expectedRow: { model: 'codestral-latest', input: 10000, output: 1200, cacheRead: 5000, cacheWrite: 0, reasoning: 0 },
    hasExplicitTotal: false,
    expectedPeriod: { totalTokens: 16200, clientTokens: 16200, clientOutputTokens: 1200 },
    expectedSession: { id: 'vibe-contract', totalTokens: 16200, outputTokens: 1200, reasoningTokens: 0 },
    writeFixture(home) {
      const dir = path.join(home, '.vibe', 'logs', 'session', 'session_20261010_080000_contract');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
        session_id: 'vibe-contract',
        start_time: '2026-10-10T08:00:00Z',
        end_time: '2026-10-10T08:05:00Z',
        config: { active_model: 'codestral-latest' },
        stats: { steps: 3, session_prompt_tokens: 15000, session_completion_tokens: 1200, session_cached_tokens: 5000 }
      }));
    }
  },
  {
    client: 'goose',
    // The total gap is inferred reasoning, not measured additive output.
    // Preserve input + output; do not inflate usage with that heuristic.
    expectedRow: { model: 'claude-sonnet-4', input: 1200, output: 340, cacheRead: 0, cacheWrite: 0, reasoning: 60 },
    hasExplicitTotal: false,
    expectedPeriod: { totalTokens: 1540, clientTokens: 1540, clientOutputTokens: 340 },
    expectedSession: { id: 'goose-contract', totalTokens: 1540, outputTokens: 340, reasoningTokens: 60 },
    writeFixture(home) {
      const { writeGooseDatabase } = require('../tests/fixtures/goose');
      writeGooseDatabase(path.join(home, '.local', 'share', 'goose', 'sessions', 'sessions.db'));
    }
  },
  {
    client: 'omp',
    expectedRow: { model: 'claude-sonnet-4-5', input: 160, output: 80, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
    hasExplicitTotal: false,
    expectedPeriod: { totalTokens: 240, clientTokens: 240, clientOutputTokens: 80 },
    expectedSession: { id: 'omp-contract', totalTokens: 240, outputTokens: 80, reasoningTokens: 0 },
    expectedPerformance: { totalDurationMs: 2500, sampleCount: 1, timedTokens: 150, timedOutputTokens: 50 },
    writeFixture(home) {
      const dir = path.join(home, '.omp', 'agent', 'sessions', '-tmp-omp-contract');
      fs.mkdirSync(dir, { recursive: true });
      const assistant = (id, start, duration, input, output) => ({
        type: 'message', id, timestamp: new Date(start + 2500).toISOString(),
        message: {
          role: 'assistant', api: 'anthropic-messages', provider: 'anthropic', model: 'claude-sonnet-4-5',
          timestamp: start, stopReason: 'stop', duration, usage: { input, output }
        }
      });
      const records = [
        { type: 'session', version: 3, id: 'omp-contract', cwd: '/tmp/omp-contract' },
        assistant('timed', 1800000000000, 2500.4, 100, 50),
        assistant('untimed', 1800000005000, undefined, 60, 30)
      ];
      fs.writeFileSync(path.join(dir, 'omp-contract.jsonl'), records.map((record) => JSON.stringify(record)).join('\n') + '\n');
    }
  },
  {
    client: 'kimi',
    expectedRow: { model: 'kimi-for-coding', input: 200, output: 120, cacheRead: 40, cacheWrite: 0, reasoning: 0 },
    hasExplicitTotal: false,
    expectedPeriod: { totalTokens: 360, clientTokens: 360, clientOutputTokens: 120 },
    expectedSession: { id: 'kimi-contract', totalTokens: 360, outputTokens: 120, reasoningTokens: 0 },
    expectedPerformance: { totalDurationMs: 4500, sampleCount: 2, timedTokens: 360, tokenCoverage: 1 },
    writeFixture(home) {
      writeKimiTimingFixture(home, false);
    }
  },
  {
    client: 'hermes',
    // Hermes stores reasoning inside output; Tokscale splits it before JSON.
    expectedRow: { model: 'claude-sonnet-4-5', input: 1000, output: 250, cacheRead: 200, cacheWrite: 50, reasoning: 150, cost: 1.25 },
    hasExplicitTotal: false,
    expectedPeriod: { totalTokens: 1650, clientTokens: 1650, clientOutputTokens: 400 },
    expectedSession: { id: 'hermes-contract', totalTokens: 1650, outputTokens: 400, reasoningTokens: 150 },
    writeFixture(home) {
      const { DatabaseSync } = require('node:sqlite');
      const dir = path.join(home, '.hermes');
      fs.mkdirSync(dir, { recursive: true });
      const db = new DatabaseSync(path.join(dir, 'state.db'));
      try {
        db.exec(`CREATE TABLE sessions (
          id TEXT PRIMARY KEY, model TEXT, billing_provider TEXT, started_at REAL,
          message_count INTEGER, input_tokens INTEGER, output_tokens INTEGER,
          cache_read_tokens INTEGER, cache_write_tokens INTEGER, reasoning_tokens INTEGER,
          actual_cost_usd REAL, estimated_cost_usd REAL
        );
        INSERT INTO sessions VALUES
          ('hermes-contract', 'claude-sonnet-4-5', 'anthropic', 1787196900, 1, 1000, 400, 200, 50, 150, 1.25, 1.25);
        CREATE TABLE session_model_usage (
          session_id TEXT, model TEXT, billing_provider TEXT, input_tokens INTEGER,
          output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER,
          reasoning_tokens INTEGER, actual_cost_usd REAL, estimated_cost_usd REAL
        );
        INSERT INTO session_model_usage VALUES
          ('hermes-contract', 'claude-sonnet-4-5', 'anthropic', 1000, 400, 200, 50, 150, 1.25, 1.25);`);
      } finally {
        db.close();
      }
    }
  },
  {
    client: 'cherrystudio',
    // Native chat ledger counts include cached input and reasoning output.
    // Agent and legacy aggregate rows overlap other sources and must be skipped.
    expectedRow: { model: 'glm-5.2', input: 620, output: 280, cacheRead: 500, cacheWrite: 80, reasoning: 60 },
    hasExplicitTotal: false,
    expectedPeriod: { totalTokens: 1540, clientTokens: 1540, clientOutputTokens: 340 },
    expectedSession: { id: 'zai', totalTokens: 1540, outputTokens: 340, reasoningTokens: 60 },
    writeFixture(home) {
      const { DatabaseSync } = require('node:sqlite');
      const appData = process.platform === 'win32'
        ? path.join(home, 'AppData', 'Roaming')
        : process.platform === 'darwin'
          ? path.join(home, 'Library', 'Application Support')
          : path.join(home, '.config');
      const dir = path.join(appData, 'CherryStudio', 'Data');
      fs.mkdirSync(dir, { recursive: true });
      const db = new DatabaseSync(path.join(dir, 'cherrystudio.sqlite'));
      try {
        db.exec(`CREATE TABLE ai_usage_record (
          id TEXT PRIMARY KEY, record_kind TEXT, message_kind TEXT,
          provider_id TEXT, model_id TEXT, input_tokens INTEGER,
          output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER,
          reasoning_tokens INTEGER, cost REAL, cost_currency TEXT, created_at INTEGER
        );
        INSERT INTO ai_usage_record VALUES
          ('chat-1', 'invocation', 'chat', 'zai', 'glm-5.2', 1200, 340, 500, 80, 60, 0.0314, 'USD', 1787196900000),
          ('agent-1', 'invocation', 'agent-session', 'zai', 'glm-5.2', 1200, 340, 500, 80, 60, 0.0314, 'USD', 1787196900000),
          ('legacy-1', 'legacy-aggregate', 'chat', 'zai', 'glm-5.2', 1200, 340, 500, 80, 60, 0.0314, 'USD', 1787196900000);`);
      } finally {
        db.close();
      }
    }
  },
  ...['codebuddy', 'workbuddy'].map((client) => ({
    client,
    // Pinned Tencent Buddy raw-usage regression: ambiguous input stays intact;
    // both cache writes and reasoning are independent additive buckets.
    expectedRow: { model: 'glm-5.2', input: 3, output: 2, cacheRead: 4, cacheWrite: 4, reasoning: 5 },
    hasExplicitTotal: false,
    expectedPeriod: { totalTokens: 18, clientTokens: 18, clientOutputTokens: 7 },
    expectedSession: { id: 'session-2', totalTokens: 18, outputTokens: 7, reasoningTokens: 5 },
    writeFixture(home) {
      const { cases } = require('../tests/fixtures/tencentBuddyUsage.json');
      const fixture = cases.find(({ name }) => name === 'parse_jsonl_file_keeps_ambiguous_raw_usage_input_unchanged');
      const dir = path.join(home, `.${client}`, 'projects', 'tm-contract');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'session-2.jsonl'), `${JSON.stringify(fixture.entry)}\n`);
    }
  })),
  {
    client: 'muse',
    // Responses usage includes 5105 cached input and 278 reasoning output.
    expectedRow: { model: MUSE_MODEL, input: 21859, output: 101, cacheRead: 5105, reasoning: 278 },
    hasExplicitTotal: false,
    expectedPeriod: { totalTokens: 27343, clientTokens: 27343, clientOutputTokens: 379 },
    expectedSession: { id: MUSE_SESSION_ID, totalTokens: 27343, outputTokens: 379, reasoningTokens: 278 },
    writeFixture(home) {
      const sessionDir = path.join(home, '.local', 'share', 'muse', 'sessions', '2026', '09', '18', MUSE_SESSION_ID);
      fs.mkdirSync(sessionDir, { recursive: true });
      fs.writeFileSync(path.join(sessionDir, 'session.jsonl'), `${JSON.stringify({
        schema_version: 1,
        stream: { kind: 'session', id: MUSE_SESSION_ID },
        sequence: 39,
        recorded_at: 1789790455896395,
        record_type: 'event',
        payload_type: 'runtime.session',
        payload_schema_version: 1,
        payload: {
          kind: 'run',
          run_id: 'c1111111-2222-4333-8444-555555555555',
          event: {
            kind: 'model_completed',
            usage: {
              input_tokens: 26964,
              output_tokens: 379,
              cached_tokens: 5105,
              cache_write_tokens: 0,
              cache_read_tokens: 5105,
              reasoning_tokens: 278
            },
            duration_ms: 5819,
            finish_reason: 'tool_calls',
            model: MUSE_MODEL
          }
        }
      })}\n`);
    }
  },
  {
    client: 'fx',
    // fx writes one aggregate snapshot per session at
    // `~/.fx/sessions/<id>/usage-v2.json`; the sibling `session.json` carries
    // the workspace root and `sessions/index.json` the title. Unlike DSH/Muse
    // its `output` stays reasoning-inclusive (the wire schema validates
    // reasoning <= output and the parser emits both verbatim), so `fx` is
    // deliberately NOT in TOKSCALE_DISJOINT_REASONING_CLIENTS — the separate
    // `reasoning` bucket is informational, not additive.
    expectedRow: { model: 'glm-5.2', input: 1200, output: 340, cacheRead: 500, cacheWrite: 80, reasoning: 60 },
    hasExplicitTotal: false,
    expectedPeriod: { totalTokens: 2120, clientTokens: 2120, clientOutputTokens: 340 },
    expectedSession: { id: FX_SESSION_ID, totalTokens: 2120, outputTokens: 340, reasoningTokens: 60 },
    writeFixture(home) {
      const sessionDir = path.join(home, '.fx', 'sessions', FX_SESSION_ID);
      fs.mkdirSync(sessionDir, { recursive: true });
      fs.writeFileSync(path.join(sessionDir, 'usage-v2.json'), JSON.stringify({
        schema_version: 2,
        session_id: FX_SESSION_ID,
        snapshot: {
          schema_version: 1,
          total_cost: 0.0314,
          input_tokens: 1200,
          output_tokens: 340,
          cache_read_tokens: 500,
          cache_write_tokens: 80,
          reasoning_tokens: 60,
          request_count: 4,
          models: [
            {
              model: 'zai/glm-5.2',
              total_cost: 0.0314,
              input_tokens: 1200,
              output_tokens: 340,
              cache_read_tokens: 500,
              cache_write_tokens: 80,
              reasoning_tokens: 60,
              request_count: 4
            }
          ]
        }
      }));
      fs.writeFileSync(path.join(sessionDir, 'session.json'), JSON.stringify({
        id: FX_SESSION_ID,
        workspace_root: '/tmp/fx-workspace',
        created_at_ms: 1787196900000,
        updated_at_ms: 1787196905040
      }));
      fs.writeFileSync(path.join(home, '.fx', 'sessions', 'index.json'), JSON.stringify({
        sessions: [{ id: FX_SESSION_ID, title: 'Refactor the zig lexer' }]
      }));
    }
  },
  {
    // Upstream legacy Claude SDK-shaped Agent journal: Anthropic usage, so
    // input excludes the cache buckets. The session id is the file stem.
    client: 'proma',
    expectedRow: { model: 'claude-sonnet-4-5', input: 1200, output: 340, cacheRead: 500, cacheWrite: 80, reasoning: 0 },
    hasExplicitTotal: false,
    expectedPeriod: { totalTokens: 2120, clientTokens: 2120, clientOutputTokens: 340 },
    expectedSession: { id: 'tm-contract', totalTokens: 2120, outputTokens: 340, reasoningTokens: 0 },
    writeFixture(home) {
      const dir = path.join(home, '.proma', 'agent-sessions');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'tm-contract.jsonl'), `${JSON.stringify({
        type: 'assistant',
        _createdAt: '2026-09-18T10:00:00Z',
        message: {
          id: 'msg_1',
          model: 'claude-sonnet-4-5',
          usage: { input_tokens: 1200, output_tokens: 340, cache_read_input_tokens: 500, cache_creation_input_tokens: 80 }
        }
      })}\n`);
    }
  },
  {
    client: 'catpaw',
    platforms: ['darwin', 'win32'],
    expectedRow: { model: 'glm-5.3-flash', input: 1200, output: 340, cacheRead: 500, cacheWrite: 80, reasoning: 0 },
    hasExplicitTotal: false,
    expectedPeriod: { totalTokens: 2120, clientTokens: 2120, clientOutputTokens: 340 },
    expectedSession: { id: /^catpaw:catpaw:[0-9a-f]{12}:catpaw-moon:[0-9a-f]{12}:tm-contract$/, totalTokens: 2120, outputTokens: 340, reasoningTokens: 0 },
    writeFixture(home) {
      const { DatabaseSync } = require('node:sqlite');
      const support = process.platform === 'win32'
        ? path.join(home, 'AppData', 'Roaming') : path.join(home, 'Library', 'Application Support');
      const dir = path.join(support, 'catpaw-moon');
      fs.mkdirSync(dir, { recursive: true });
      const db = new DatabaseSync(path.join(dir, 'catpaw-memory-tm-contract.db'));
      try {
        db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, extra TEXT NOT NULL,
          conversation_id TEXT GENERATED ALWAYS AS (json_extract(extra, '$.conversationId')) STORED);
          CREATE TABLE ui_sdk_messages (conversation_id TEXT NOT NULL, seq INTEGER NOT NULL,
          message_id TEXT NOT NULL, role TEXT NOT NULL, payload TEXT NOT NULL, created_at_ms INTEGER,
          updated_at_ms INTEGER NOT NULL, schema_version INTEGER NOT NULL DEFAULT 1,
          PRIMARY KEY(conversation_id, seq));`);
        db.prepare('INSERT INTO sessions VALUES (?, ?)').run('s', JSON.stringify({
          conversationId: 'tm-contract', persistedModelId: 91,
          persistedModelSelection: { isAuto: false, modelId: 91 }
        }));
        db.prepare('INSERT INTO ui_sdk_messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
          'tm-contract', 1, 'm1', 'assistant', JSON.stringify({ extra: { contextInfo: { usage: {
            promptTokens: 1200, completionTokens: 340, cacheReadTokens: 500, cacheWriteTokens: 80, totalTokens: 2120
          } } } }), 1789725600000, 1789725600000, 1
        );
      } finally { db.close(); }
    }
  },
  {
    client: 'qoder',
    expectedRow: { model: 'claude-sonnet-4-6', input: 1660, output: 200, cacheRead: 1240, cacheWrite: 0, reasoning: 90 },
    hasExplicitTotal: false,
    expectedPeriod: { totalTokens: 3190, clientTokens: 3190, clientOutputTokens: 290 },
    expectedSession: { id: 'global-qsess-1', totalTokens: 3190, outputTokens: 290, reasoningTokens: 90 },
    writeFixture(home) {
      const dir = path.join(home, '.qoder', 'projects', 'ws');
      fs.mkdirSync(dir, { recursive: true });
      const message = { type: 'assistant', sessionId: 'global-qsess-1', cwd: '/tmp/qoder-global-workspace', timestamp: '2026-09-18T10:00:00Z', message: { id: 'global-m1', model: 'claude-sonnet-4-6', usage: { input_tokens: 1000, cache_read_input_tokens: 600, output_tokens: 120, thinking_tokens: 60 } } };
      const gemini = { ...message, message: { ...message.message, id: 'global-m2', usage: { promptTokenCount: 100, cachedContentTokenCount: 40, candidatesTokenCount: 20, thoughtsTokenCount: 10, totalTokenCount: 130 } } };
      const placeholder = { ...message, message: { ...message.message, model: 'auto', usage: undefined } };
      const stale = { ...message, message: { ...message.message, model: 'auto', usage: { input_tokens: 1000, cache_read_input_tokens: 600, output_tokens: 2 } } };
      const staleGemini = { ...gemini, message: { ...gemini.message, usage: { promptTokenCount: 100, candidatesTokenCount: 2, totalTokenCount: 102 } } };
      // Candidates already include thoughts; an incomplete copy lacks that split.
      const inclusive = { ...message, message: { ...message.message, id: 'global-m3', usage: { promptTokenCount: 100, candidatesTokenCount: 30, totalTokenCount: 130 } } };
      const complete = { ...inclusive, message: { ...inclusive.message, usage: { ...inclusive.message.usage, thoughtsTokenCount: 10 } } };
      const cross = { ...inclusive, message: { ...inclusive.message, id: 'global-m4' } };
      const crossComplete = { ...complete, message: { ...complete.message, id: 'global-m4' } };
      const unsplit = { ...message, message: { ...message.message, id: 'global-m5', usage: { input_tokens: 1000, output_tokens: 20 } } };
      const split = { ...unsplit, message: { ...unsplit.message, usage: { input_tokens: 400, cache_read_input_tokens: 600, output_tokens: 20 } } };
      fs.writeFileSync(path.join(dir, 'a-stale.jsonl'), `${JSON.stringify(stale)}\n${JSON.stringify(staleGemini)}\n${JSON.stringify(cross)}\n${JSON.stringify(unsplit)}\n`);
      fs.writeFileSync(path.join(dir, 'tm-contract.jsonl'), [placeholder, message, gemini, inclusive, complete, crossComplete, split].map(row => JSON.stringify(row)).join('\n') + '\n');
    }
  },
  {
    // CN Anthropic input includes cache reads; Gemini promptTokenCount is
    // split exactly once. Both formats emit disjoint reasoning tokens.
    client: 'qodercn',
    expectedRow: { model: 'openai/gpt-5', input: 660, output: 180, cacheRead: 640, cacheWrite: 0, reasoning: 90 },
    hasExplicitTotal: false,
    expectedPeriod: { totalTokens: 1570, clientTokens: 1570, clientOutputTokens: 270 },
    expectedSession: { id: QODER_CN_SESSION_ID, totalTokens: 1570, outputTokens: 270, reasoningTokens: 90 },
    writeFixture(home) {
      const dir = path.join(home, '.qoder-cn', 'projects', 'ws');
      fs.mkdirSync(dir, { recursive: true });
      const message = {
        type: 'assistant', sessionId: 'qsess-1', cwd: '/tmp/qoder-workspace', timestamp: '2026-09-18T10:00:00Z',
        message: { id: 'm1', model: 'qoder-custom-abc/openai/gpt-5', usage: { input_tokens: 1000, cache_read_input_tokens: 600, output_tokens: 120, thinking_tokens: 60 } }
      };
      const placeholder = { ...message, message: { ...message.message, model: 'auto', usage: undefined } };
      const gemini = { ...message, message: { ...message.message, id: 'm2', usage: { promptTokenCount: 100, cachedContentTokenCount: 40, candidatesTokenCount: 20, thoughtsTokenCount: 10, totalTokenCount: 130 } } };
      const inclusive = { ...message, message: { ...message.message, id: 'm3', usage: { promptTokenCount: 100, candidatesTokenCount: 30, totalTokenCount: 130 } } };
      const complete = { ...inclusive, message: { ...inclusive.message, usage: { ...inclusive.message.usage, thoughtsTokenCount: 10 } } };
      const cross = { ...inclusive, message: { ...inclusive.message, id: 'm4' } };
      const crossComplete = { ...complete, message: { ...complete.message, id: 'm4' } };
      fs.writeFileSync(path.join(dir, 'tm-contract.jsonl'), [placeholder, message, gemini, inclusive, complete, crossComplete].map(row => JSON.stringify(row)).join('\n') + '\n');
      const staleCopies = [message, gemini, inclusive, cross].map(row => ({ ...row, message: { ...row.message, model: 'auto' } }));
      fs.writeFileSync(path.join(dir, 'a-stale.jsonl'), staleCopies.map(row => JSON.stringify(row)).join('\n') + '\n');
      fs.writeFileSync(path.join(dir, 'z-fork.jsonl'), `${JSON.stringify(cross)}\n`);
    }
  },
  {
    // The fork's `mcode` supplement (crates/tokscale-core/src/token_monitor/
    // mcode.rs) reads MiniMax Code's runtime store. Pi usage keeps cache reads
    // out of `input`, and a message retained across compaction appears in both
    // the snapshot and the active history but is counted once.
    client: 'mcode',
    expectedRow: { model: 'minimax-m2.5', input: 1500, output: 60, cacheRead: 700, cacheWrite: 30, reasoning: 0 },
    hasExplicitTotal: false,
    expectedPeriod: { totalTokens: 2290, clientTokens: 2290, clientOutputTokens: 60 },
    expectedSession: { id: MCODE_SESSION_ID, totalTokens: 2290, outputTokens: 60, reasoningTokens: 0 },
    writeFixture(home) {
      const dir = path.join(home, '.minimax', 'v2', 'sessions', '2026', '09', '18', '10-00-00-000-session_tm-contract');
      fs.mkdirSync(path.join(dir, 'snapshots'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
        schemaVersion: 1,
        sessionId: MCODE_SESSION_ID,
        createdAtMs: 1789725600000
      }));
      const assistant = (messageId, turnId, timestamp, usage) => JSON.stringify({
        message_id: messageId,
        turn_id: turnId,
        message: {
          role: 'assistant',
          api: 'openai-completions',
          provider: 'minimax',
          model: 'MiniMax-M2.5',
          usage: { ...usage, totalTokens: 0, cost: { total: 0 } },
          timestamp
        }
      });
      const first = assistant('msg-a', 'turn-1', 1789725601000, { input: 1000, output: 40, cacheRead: 300, cacheWrite: 30 });
      const second = assistant('msg-b', 'turn-2', 1789725602000, { input: 500, output: 20, cacheRead: 400, cacheWrite: 0 });
      fs.writeFileSync(path.join(dir, 'snapshots', 'g000000000000--compact-1.jsonl'), `${first}\n`);
      fs.writeFileSync(path.join(dir, 'messages.jsonl'), `${first}\n${second}\n`);
      // turn-1 was also run through `tokscale headless mcode exec`, so
      // upstream's lane counts it from the capture and the store must not.
      const capture = path.join(home, '.config', 'tokscale', 'headless', 'mcode');
      fs.mkdirSync(capture, { recursive: true });
      fs.writeFileSync(path.join(capture, 'tm-contract.jsonl'), `${JSON.stringify({
        schemaVersion: 1,
        timestampMs: 1789725601000,
        sessionId: MCODE_SESSION_ID,
        turnId: 'turn-1',
        type: 'exec.completed',
        result: {
          type: 'exec.result',
          status: 'succeeded',
          model: { providerId: 'minimax', modelId: 'MiniMax-M2.5' },
          usage: { inputTokens: 1000, outputTokens: 40, cacheReadTokens: 300, cacheWriteTokens: 30, totalTokens: 1040 }
        }
      })}\n`);
    }
  },
  {
    // Senpi (OmO Native) reuses the Pi JSONL parser. usage.reasoning is a
    // subset of output, and tokscale leaves the additive reasoning bucket at 0.
    client: 'senpi',
    expectedRow: { model: 'claude-sonnet-4', input: 100, output: 40, cacheRead: 20, cacheWrite: 5, reasoning: 0 },
    hasExplicitTotal: false,
    expectedPeriod: { totalTokens: 165, clientTokens: 165, clientOutputTokens: 40 },
    expectedSession: { id: 'senpi-contract', totalTokens: 165, outputTokens: 40, reasoningTokens: 0 },
    writeFixture(home) {
      const dir = path.join(home, '.omo', 'agent', 'sessions', '-tmp-workspace');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, '2026-07-29T15-19-53-436Z_senpi-contract.jsonl'), [
        JSON.stringify({
          type: 'session', version: 3, id: 'senpi-contract',
          timestamp: '2026-07-29T15:19:53.436Z', cwd: '/tmp/workspace'
        }),
        JSON.stringify({
          type: 'model_change', id: 'a1', parentId: null,
          timestamp: '2026-07-29T15:19:53.500Z', provider: 'anthropic', modelId: 'claude-sonnet-4'
        }),
        JSON.stringify({
          type: 'message', id: 'b2', parentId: 'a1', timestamp: '2026-07-29T15:20:01.000Z',
          message: {
            role: 'assistant', model: 'claude-sonnet-4', provider: 'anthropic',
            api: 'anthropic-messages', stopReason: 'stop',
            usage: {
              input: 100, output: 40, cacheRead: 20, cacheWrite: 5,
              totalTokens: 165, reasoning: 10,
              cost: { input: 0.001, output: 0.002, cacheRead: 0.0001, cacheWrite: 0.0001, total: 0.0032 }
            }
          }
        })
      ].join('\n') + '\n');
    }
  }
]);

// Second capability this fixture proves: the collector asks for the fork's
// workspace-joined grouping so one scan can attribute sessions to projects. A
// pin that quietly loses that patch would still parse DSH correctly and still
// report the right totals — the collector would just fall back and projects
// would go back to being re-derived by reopening every transcript, which no
// other test can see. Under `upstream` mode the assertion inverts: the binary
// is not expected to carry a downstream patch, so what gets pinned instead is
// the rejection the fallback keys on.
const SESSION_GROUP_BY = 'client,workspace,session,model';
const EXPECTED_SESSION = {
  client: FIXTURE_CLIENT,
  sessionId: FIXTURE_SESSION_ID,
  firstActiveMs: 1785730448979,
  lastActiveMs: 1785730448979
};
const EXPECTED_WORKSPACE = { workspaceKey: '/tmp/dsh-workspace', label: 'dsh-workspace' };
// isUnknownTokscaleGroupByError() in src/shared/collector.js matches this.
const GROUP_BY_REJECTION = /invalid group-by value/i;

// Guaranteed-unreachable loopback port (nothing listens on 9/discard), used
// as an offline guarantee for pricing lookups even if TOKSCALE_PRICING_CACHE_ONLY
// is ever bypassed by a future code path — same technique tokscale's own
// harness uses.
const BLACKHOLE_PROXY = 'http://127.0.0.1:9';

function applicableTokenContracts(platform = process.platform) {
  return TOKEN_CONTRACT_CASES.filter((contract) => !contract.platforms || contract.platforms.includes(platform));
}

function writeFixtureHome(modelContract) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-dsh-fixture-'));
  const sessionDir = path.join(home, '.dsh', 'sessions', FIXTURE_WORKSPACE_DIR, FIXTURE_SESSION_ID);
  fs.mkdirSync(sessionDir, { recursive: true });
  // Plain-text session.jsonl (no zstd framing needed): DSH's `compression:
  // none` backend writes this exact spelling, and the scanner/parser both
  // sniff the frame magic rather than assume compression, so this and a
  // zstd-compressed session.jsonl.zstd are equivalent inputs.
  const lines = [...FIXTURE_LINES];
  if (modelContract) {
    const turn = JSON.parse(lines[1]);
    const source = turn.data.message.source;
    source.model = modelContract.sourceModel;
    source.replayState = { response: { id: 'chatcmpl-keepalive', responseModel: modelContract.responseModel } };
    lines[1] = JSON.stringify(turn);
    if (modelContract.headerModel) lines.splice(1, 0, JSON.stringify({
      type: 'request/header', data: { header: { config: { model: modelContract.headerModel, provider: 'deepseek' } } }
    }));
  }
  fs.writeFileSync(path.join(sessionDir, 'session.jsonl'), `${lines.join('\n')}\n`);
  if (!modelContract) for (const contract of applicableTokenContracts()) contract.writeFixture(home);
  return home;
}

// Empty-but-fresh pricing cache: TOKSCALE_PRICING_CACHE_ONLY=1 stops the
// pricing service from fetching, but it still needs *some* non-stale cache
// file to read instead of treating the cache as missing. Content is
// deliberately empty — this fixture doesn't assert on cost, only on the
// token buckets — matching tokscale's own prime_pricing_cache() fixture.
function primePricingCache(configDir) {
  const cacheDir = path.join(configDir, 'cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const now = Math.floor(Date.now() / 1000);
  const empty = JSON.stringify({ timestamp: now, data: {} });
  fs.writeFileSync(path.join(cacheDir, 'pricing-litellm.json'), empty);
  fs.writeFileSync(path.join(cacheDir, 'pricing-openrouter.json'), empty);
  fs.writeFileSync(path.join(cacheDir, 'pricing-models-dev.json'), empty);
}

function writeKimiTimingFixture(home, nativeOnly) {
  const sessionId = nativeOnly ? 'kimi-native-contract' : 'kimi-contract';
  const model = nativeOnly ? 'kimi-code/k3.1-pro' : 'kimi-code/kimi-for-coding';
  const usage = { inputOther: 100, output: 60, inputCacheRead: 20, inputCacheCreation: 0 };
  const legacy = [
    { type: 'llm.request', model, turnStep: '0.1', time: 1800000000000 },
    { type: 'context.append_loop_event', agentId: 'main', time: 1800000000100,
      event: { type: 'step.begin', uuid: 'synthetic-legacy-step', turnId: '0', step: 1 } },
    { type: 'usage.record', model, usageScope: 'turn', time: 1800000003000, usage }
  ];
  const native = [
    { type: 'context.append_loop_event', agentId: 'main', time: 1800000010000,
      event: { type: 'step.begin', uuid: 'synthetic-step' } },
    { type: 'usage.record', agentId: 'main', model, usageScope: 'turn', time: 1800000011500, usage },
    { type: 'context.append_loop_event', agentId: 'main', time: 1800000016000,
      event: { type: 'step.end', uuid: 'synthetic-step', messageId: 'synthetic-message', usage,
        llmFirstTokenLatencyMs: 500, llmStreamDurationMs: 1000 } }
  ];
  const records = nativeOnly ? native : [...legacy, ...native];
  writeKimiRecords(home, sessionId, records);
}

function writeKimiRecords(home, sessionId, records) {
  const dir = path.join(home, '.kimi-code', 'sessions', 'workspace', sessionId, 'agents', 'main');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'wire.jsonl'), records.map((record) => JSON.stringify(record)).join('\n') + '\n');
}

const KIMI_NATIVE_TIMING_CONTRACT = Object.freeze({
  client: 'kimi',
  expectedRow: { model: 'k3.1-pro', input: 100, output: 60, cacheRead: 20, cacheWrite: 0, reasoning: 0 },
  hasExplicitTotal: false,
  expectedPeriod: { totalTokens: 180, clientTokens: 180, clientOutputTokens: 60 },
  expectedSession: { id: 'kimi-native-contract', totalTokens: 180, outputTokens: 60, reasoningTokens: 0 },
  expectedPerformance: { totalDurationMs: 1500, sampleCount: 1, timedTokens: 180, tokenCoverage: 1 },
  writeFixture(home) { writeKimiTimingFixture(home, true); }
});

// The CLI always serializes performance; no timing means zero samples/counters
// and a null rate, rather than an omitted JSON property.
const KIMI_UNTIMED_PERFORMANCE = Object.freeze({
  msPer1KTokens: null, totalDurationMs: 0, timedTokens: 0, timedOutputTokens: 0,
  timedReasoningTokens: 0, sampleCount: 0, tokenCoverage: 0
});

const KIMI_UNTIMED_CONTRACT_CASES = Object.freeze([
  {
    ...KIMI_NATIVE_TIMING_CONTRACT,
    expectedSession: { ...KIMI_NATIVE_TIMING_CONTRACT.expectedSession, id: 'kimi-mismatched-step-contract' },
    expectedPerformance: KIMI_UNTIMED_PERFORMANCE,
    writeFixture(home) {
      writeKimiRecords(home, 'kimi-mismatched-step-contract', [
        { type: 'llm.request', model: 'kimi-code/k3.1-pro', turnStep: '0.1', time: 1800000000000 },
        { type: 'context.append_loop_event', agentId: 'main', time: 1800000000100,
          event: { type: 'step.begin', uuid: 'synthetic-different-step', turnId: '0', step: 2 } },
        { type: 'usage.record', agentId: 'main', model: 'kimi-code/k3.1-pro', usageScope: 'turn', time: 1800000003000,
          usage: { inputOther: 100, output: 60, inputCacheRead: 20, inputCacheCreation: 0 } }
      ]);
    }
  },
  {
    ...KIMI_NATIVE_TIMING_CONTRACT,
    expectedSession: { ...KIMI_NATIVE_TIMING_CONTRACT.expectedSession, id: 'kimi-no-timing-contract' },
    expectedPerformance: KIMI_UNTIMED_PERFORMANCE,
    writeFixture(home) {
      writeKimiRecords(home, 'kimi-no-timing-contract', [
        { type: 'usage.record', agentId: 'main', model: 'kimi-code/k3.1-pro', usageScope: 'turn', time: 1800000003000,
          usage: { inputOther: 100, output: 60, inputCacheRead: 20, inputCacheCreation: 0 } }
      ]);
    }
  }
]);

function verifyKimiTimingContracts(binPath) {
  for (const contract of [KIMI_NATIVE_TIMING_CONTRACT, ...KIMI_UNTIMED_CONTRACT_CASES]) {
    const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tm-kimi-timing-'));
    try {
      contract.writeFixture(home);
      assertTokenContract(runAgainstFixture(binPath, home, 'client,session,model', 'kimi'), contract);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }
}

function hermeticEnv(home) {
  const configDir = path.join(home, '.config', 'tokscale');
  primePricingCache(configDir);

  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home, // Windows equivalent of HOME for path resolution
    APPDATA: path.join(home, 'AppData', 'Roaming'), // Isolate Windows application-data roots.
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    TOKSCALE_CONFIG_DIR: configDir,
    TOKSCALE_PRICING_CACHE_ONLY: '1',
    HTTP_PROXY: BLACKHOLE_PROXY,
    HTTPS_PROXY: BLACKHOLE_PROXY,
    ALL_PROXY: BLACKHOLE_PROXY,
    http_proxy: BLACKHOLE_PROXY,
    https_proxy: BLACKHOLE_PROXY,
    all_proxy: BLACKHOLE_PROXY
  };
  // Scan-path overrides that must not leak in from the runner/dev shell —
  // DSH_HOME in particular would otherwise redirect the scan away from the
  // fixture entirely, since DSH resolves it ahead of `~/.dsh`. The Qoder CN
  // overrides would do the same for the fork-only qodercn client, and the
  // MiniMax data-directory overrides for the fork's mcode supplement.
  for (const key of [
    'NO_PROXY', 'no_proxy', 'TOKSCALE_EXTRA_DIRS', 'KIMI_CODE_HOME', 'CODEX_HOME', 'DSH_HOME', 'HERMES_HOME', 'GOOSE_PATH_ROOT',
    'QODER_CONFIG_DIR', 'TOKEN_MONITOR_QODER_CN_PROJECTS_PATH', 'QODERCN_CONFIG_DIR',
    'VIBE_HOME', 'MINIMAX_DATA_DIR', 'MAVIS_DATA_DIR', 'TOKSCALE_HEADLESS_DIR',
    'JCODE_HOME', 'GEMINI_CLI_HOME', 'PRIME_AGENT_SESSION_DIR', 'PRIME_AGENT_CODING_AGENT_SESSION_DIR', 'PRIME_AGENT_CODING_AGENT_DIR',
    'SENPI_CODING_AGENT_DIR', 'SENPI_CODING_AGENT_SESSION_DIR', 'RAVEN_HOME'
  ]) {
    delete env[key];
  }
  return env;
}

function spawnFixture(binPath, home, groupBy, client = FIXTURE_CLIENT) {
  return spawnSync(binPath, ['--json', '--client', client, '--group-by', groupBy, '--no-spinner'], {
    encoding: 'utf8',
    timeout: 15_000,
    env: hermeticEnv(home)
  });
}

function runAgainstFixture(binPath, home, groupBy = 'client,model', client = FIXTURE_CLIENT) {
  const result = spawnFixture(binPath, home, groupBy, client);
  if (result.error) throw new Error(`Fixture run failed to execute: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`Fixture run exited ${result.status}: ${result.stderr || result.stdout}`);
  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(`Fixture run did not produce valid JSON:\n${result.stdout}`, { cause: error });
  }
  return parsed;
}

function assertExpected(parsed, expected = EXPECTED) {
  const entries = Array.isArray(parsed.entries) ? parsed.entries : [];
  if (entries.length !== 1) {
    throw new Error(`Expected exactly 1 fixture entry, got ${entries.length}: ${JSON.stringify(parsed)}`);
  }
  const entry = entries[0];
  const mismatches = Object.entries(expected).filter(([key, value]) => entry[key] !== value);
  if (mismatches.length > 0) {
    throw new Error(
      `DSH fixture mismatch — expected ${JSON.stringify(expected)}, got ${JSON.stringify(entry)}. ` +
        'If this is a legitimate upstream behavior change, update EXPECTED and scripts/vendor/tokscale.json together, do not just silence this check.'
    );
  }
}

function assertTokenContract(parsed, contract) {
  const entries = Array.isArray(parsed.entries) ? parsed.entries : [];
  const expectedRows = [contract.expectedRow, ...(contract.additionalRows || [])]
    .map((row) => ({ client: contract.scanClient || contract.client, ...row }));
  const explicitTotalKeys = ['totalTokens', 'total_tokens', 'totalTokenCount', 'total_token_count', 'tokens', 'tokenCount', 'token_count'];
  if (entries.length !== expectedRows.length || expectedRows.some((expected) => !entries.some((entry) =>
    Object.entries(expected).every(([key, value]) => entry[key] === value))) ||
      entries.some((entry) => explicitTotalKeys.some((key) => Object.hasOwn(entry, key)) !== contract.hasExplicitTotal)) {
    throw new Error(
      `${contract.client} fixture mismatch — expected ${JSON.stringify(expectedRows)} and ` +
      `hasExplicitTotal=${contract.hasExplicitTotal}, got ${JSON.stringify(entries)}. ` +
      'If Tokscale changes its JSON token contract, update Token Monitor normalization and this fixture together.'
    );
  }
  const usage = extractUsageFromTokscale(parsed);
  if (contract.expectedPerformance) {
    const performance = entries[0]?.performance;
    const mismatches = Object.entries(contract.expectedPerformance)
      .filter(([key, value]) => performance?.[key] !== value);
    const expectedTimedOutput = contract.expectedPerformance.timedOutputTokens ?? contract.expectedPeriod.clientOutputTokens;
    if (entries.length !== 1 || mismatches.length || usage.timedTokens !== contract.expectedPerformance.timedTokens ||
        usage.timedOutputTokens !== expectedTimedOutput ||
        usage.timedDurationMs !== contract.expectedPerformance.totalDurationMs) {
      throw new Error(`${contract.client} timing contract mismatch: ${JSON.stringify(performance)}`);
    }
  }
  const expected = contract.expectedPeriod;
  const sessionId = contract.expectedSession?.id;
  const sessionKey = sessionId instanceof RegExp
    ? Object.keys(usage.sessions).find((key) => sessionId.test(key))
    : `${contract.client}:${sessionId}`;
  const session = contract.expectedSession && usage.sessions[sessionKey];
  const sessionMismatches = contract.expectedSession && Object.entries(contract.expectedSession)
    .filter(([key, value]) => key !== 'id' && session?.[key] !== value);
  if (usage.totalTokens !== expected.totalTokens || usage.clients[contract.client] !== expected.clientTokens ||
      usage.clientOutputs[contract.client] !== expected.clientOutputTokens || sessionMismatches?.length > 0) {
    throw new Error(`${contract.client} normalization mismatch — expected ${JSON.stringify(expected)}, got ${JSON.stringify(usage)}.`);
  }
}

function assertSessionMetadata(parsed) {
  const entry = (Array.isArray(parsed.entries) ? parsed.entries : [])[0];
  if (!entry || entry.sessionId !== FIXTURE_SESSION_ID || entry.workspaceKey !== EXPECTED_WORKSPACE.workspaceKey) {
    throw new Error(
      `Expected the joined grouping to put both the session id and its workspace on the row, got ${JSON.stringify(entry)}.`
    );
  }
  const session = (Array.isArray(parsed.sessions) ? parsed.sessions : [])[0];
  const sessionMismatches = Object.entries(EXPECTED_SESSION).filter(([key, value]) => session?.[key] !== value);
  if (sessionMismatches.length > 0) {
    throw new Error(
      `Session metadata mismatch — expected ${JSON.stringify(EXPECTED_SESSION)}, got ${JSON.stringify(session)}.`
    );
  }
  const workspace = (Array.isArray(parsed.workspaces) ? parsed.workspaces : [])[0];
  const workspaceMismatches = Object.entries(EXPECTED_WORKSPACE).filter(([key, value]) => workspace?.[key] !== value);
  if (workspaceMismatches.length > 0) {
    throw new Error(
      `Workspace metadata mismatch — expected ${JSON.stringify(EXPECTED_WORKSPACE)}, got ${JSON.stringify(workspace)}.`
    );
  }
}

function assertGroupByRejected(result) {
  const output = `${result.stderr || ''}${result.stdout || ''}`;
  if (result.status === 0 || !GROUP_BY_REJECTION.test(output)) {
    throw new Error(
      `Expected an upstream binary to reject '${SESSION_GROUP_BY}' with the message the collector's fallback matches, ` +
        `got exit ${result.status}: ${output.trim() || '(no output)'}. If upstream now accepts it, the collector's ` +
        'fallback and this check should be revisited together.'
    );
  }
}

function verifyGooseScannerContract(binPath) {
  const assert = require('node:assert/strict');
  const { writeGooseDatabase, insertGooseRow } = require('../tests/fixtures/goose');
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tm-goose-contract-'));
  const env = hermeticEnv(home);
  // Pin local date boundaries as well as the fixture clock.
  env.TZ = 'UTC';
  const run = (overrides = {}, args = []) => {
    const result = spawnSync(binPath, ['--json', '--client', 'goose', '--group-by', 'client,session,model', '--no-spinner', ...args], {
      encoding: 'utf8', timeout: 15_000, env: { ...env, ...overrides }
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const counters = (parsed) => Object.fromEntries(parsed.entries.map((row) => [row.sessionId,
    [row.input, row.output, row.reasoning]]));
  const historyAt = (todayKey) => {
    const graphResult = spawnSync(binPath, ['graph', '--client', 'goose', '--no-spinner'], {
      encoding: 'utf8', timeout: 15_000, env
    });
    assert.equal(graphResult.status, 0, graphResult.stderr);
    const { parseGraphResult, normalizeHistory } = require('../src/shared/history');
    return normalizeHistory(parseGraphResult(JSON.parse(graphResult.stdout)), { todayKey });
  };
  const xdg = path.join(home, '.local', 'share', 'goose', 'sessions', 'sessions.db');
  let writer;
  try {
    writeGooseDatabase(xdg, [
      {},
      { id: 'fallback', accumulatedTotal: null, accumulatedInput: null, accumulatedOutput: null },
      { id: 'mixed', accumulatedTotal: null, accumulatedInput: null, accumulatedOutput: 20 },
      { id: 'zero', accumulatedInput: 0, accumulatedOutput: 0, accumulatedTotal: 0 },
      { id: 'no-model', model: ' ' }
    ]);
    const parsed = run();
    assert.deepEqual(counters(parsed), {
      'goose-contract': [1200, 340, 60], fallback: [70, 30, 0], mixed: [70, 20, 10]
    });
    const usage = extractUsageFromTokscale(parsed);
    assert.equal(usage.totalTokens, 1730);
    assert.equal(usage.clientOutputs.goose, 390);
    const history = historyAt('2026-08-21');
    assert.equal(history.summary.totalTokens, 1730);
    assert.equal(history.daily.length, 1);
    assert.equal(history.daily[0].date, '2026-08-20');
    assert.equal(history.daily[0].perClient.goose.tokens, 1730);
    assert.equal(history.daily[0].outputTokens, 390);
    assert.equal(extractUsageFromTokscale(run({}, ['--since', '2026-08-20', '--until', '2026-08-20'])).totalTokens, 1730);
    assert.equal(run({}, ['--since', '2026-08-21', '--until', '2026-08-21']).entries.length, 0);
    fs.rmSync(xdg);

    // A raw absolute override is authoritative; invalid overrides use defaults.
    const customRoot = path.join(home, 'custom');
    const candidates = [
      path.join(customRoot, 'data', 'sessions', 'sessions.db'), xdg,
      path.join(home, 'Library', 'Application Support', 'goose', 'sessions', 'sessions.db'),
      path.join(home, 'Library', 'Application Support', 'Block', 'goose', 'sessions', 'sessions.db'),
      path.join(home, '.local', 'share', 'Block', 'goose', 'sessions', 'sessions.db')
    ];
    candidates.forEach((file, i) => writeGooseDatabase(file, [{ id: `priority-${i}`, accumulatedInput: (i + 1) * 100 }]));
    // Windows checkout and TEMP can be on different drives; relative(cwd, root)
    // then returns an absolute path and accidentally tests a valid override.
    const relativeRoot = path.relative(home, customRoot);
    assert.equal(path.isAbsolute(relativeRoot), false, 'fixture override must be relative');
    assert.deepEqual(Object.keys(counters(run({ GOOSE_PATH_ROOT: relativeRoot }))), ['priority-1'], 'relative override is ignored');
    assert.deepEqual(Object.keys(counters(run({ GOOSE_PATH_ROOT: ` ${customRoot} ` }))), ['priority-1']);
    assert.deepEqual(Object.keys(counters(run({ GOOSE_PATH_ROOT: customRoot }))), ['priority-0']);
    fs.rmSync(candidates[0]);
    assert.equal(run({ GOOSE_PATH_ROOT: customRoot }).entries.length, 0);
    // Default candidates are first-existing, never a union. Empty shadows too.
    for (let i = 1; i < candidates.length; i += 1) {
      assert.deepEqual(Object.keys(counters(run())), [`priority-${i}`]);
      if (i === 1) {
        fs.rmSync(candidates[i]);
        writeGooseDatabase(candidates[i], []);
        assert.equal(run().entries.length, 0);
      }
      fs.rmSync(candidates[i]);
    }
    const extra = path.join(home, 'extra');
    writeGooseDatabase(path.join(extra, 'sessions.db'));
    assert.equal(run({ TOKSCALE_EXTRA_DIRS: `goose:${extra}` }).entries.length, 0);
    const windowsDb = path.join(home, 'AppData', 'Roaming', 'Block', 'goose', 'data', 'sessions', 'sessions.db');
    writeGooseDatabase(windowsDb);
    writeGooseDatabase(path.join(home, 'Library', 'Application Support', 'Block', 'goose', 'data', 'sessions', 'sessions.db'));
    assert.equal(extractUsageFromTokscale(run()).totalTokens, process.platform === 'win32' ? 1540 : 0);
    // Explicit --home inspects only that profile, on every host platform.
    assert.equal(extractUsageFromTokscale(run({
      GOOSE_PATH_ROOT: customRoot, APPDATA: path.join(home, 'unrelated-appdata')
    }, ['--home', home])).totalTokens, 1540);
    fs.rmSync(windowsDb);

    writer = writeGooseDatabase(xdg, [{}], { wal: true });
    assert.ok(fs.statSync(`${xdg}-wal`).size > 0);
    assert.equal(extractUsageFromTokscale(run()).totalTokens, 1540);
    insertGooseRow(writer, { id: 'wal-next', accumulatedInput: 200, accumulatedOutput: 50, accumulatedTotal: 250 });
    assert.equal(extractUsageFromTokscale(run()).totalTokens, 1790);
    // Without a ledger, even a later WAL write stays on the creation date.
    assert.equal(run({}, ['--since', '2026-08-21']).entries.length, 0);

    // Goose dual-writes call usage and the cumulative counters.
    writer.exec(`
      CREATE TABLE usage_ledger (
        id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, created_timestamp INTEGER NOT NULL,
        model TEXT, input_tokens INTEGER, output_tokens INTEGER, total_tokens INTEGER, cost_source TEXT
      );
      INSERT INTO usage_ledger VALUES
        (1, 'goose-contract', unixepoch('2026-09-01T12:00:00Z'), NULL, 1200, 340, 1600, 'carried_forward'),
        (2, 'goose-contract', unixepoch('2026-09-01T12:00:01Z'), NULL, 800, 200, 1000, NULL);
      UPDATE sessions SET accumulated_input_tokens = 2000, accumulated_output_tokens = 540,
        accumulated_total_tokens = 2600 WHERE id = 'goose-contract';
    `);
    assert.equal(extractUsageFromTokscale(run()).totalTokens, 2790);
    assert.equal(extractUsageFromTokscale(run({}, ['--since', '2026-09-01', '--until', '2026-09-01'])).totalTokens,
      1000, 'a resumed Goose session must count its new call on the call date');
    assert.equal(extractUsageFromTokscale(run({}, ['--since', '2026-08-01', '--until', '2026-08-31'])).totalTokens,
      1790, 'Goose must count carried-forward usage once on the creation date');
    const ledgerHistory = historyAt('2026-09-01');
    assert.deepEqual(ledgerHistory.daily.map(row => [row.date, row.perClient.goose.tokens]),
      [['2026-08-20', 1790], ['2026-09-01', 1000]]);
  } finally {
    writer?.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

// WorkBuddy 5.x reports per-call latency without a turn-metrics record.
// Check the counters the live rate tracker consumes, including warm reads.
function verifyBuddyTimingContract(binPath) {
  const assert = require('node:assert/strict');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-buddy-timing-'));
  const model = 'deepseek-v4.1-flash';
  const entry = {
    type: 'function_call', timestamp: 1782950399000, sessionId: 'timing',
    providerData: { model, rawUsage: {
      prompt_tokens: 119413, completion_tokens: 541, total_tokens: 119954,
      model_calls: [{ duration_ms: 4782, time_to_first_token_ms: 1983, output_tokens: 541 }]
    } }
  };
  try {
    for (const client of ['workbuddy', 'codebuddy']) {
      const dir = path.join(home, `.${client}`, 'projects', 'tm-contract');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'timing.jsonl'), `${JSON.stringify(entry)}\n`);
      for (let scan = 0; scan < 2; scan++) {
        const period = extractUsageFromTokscale(runAgainstFixture(binPath, home, 'client,session,model', client));
        assert.equal(period.totalTokens, 119954, client);
        assert.deepEqual(period.modelThroughput[model], {
          timedTokens: 119954, timedOutputTokens: 541, timedDurationMs: 4782
        }, client);
      }
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function verifyCodexOutputRateContract(binPath) {
  const assert = require('node:assert/strict');
  const { createLiveTokenRateTracker } = require('../src/electron/renderer/tokenRatePresentation');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-codex-rate-contract-'));
  const file = path.join(home, '.codex', 'sessions', 'rate.jsonl');
  const row = (second, type, payload) => JSON.stringify({ timestamp: `2040-01-01T00:00:${String(second).padStart(2, '0')}Z`, type, payload });
  const usage = output => ({ input_tokens: 100, output_tokens: output, reasoning_output_tokens: 0 });
  const count = (second, total, last) => row(second, 'event_msg', { type: 'token_count', info: {
    total_token_usage: usage(total), last_token_usage: usage(last)
  } });
  const message = text => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
  const lines = [row(0, 'turn_context', { model: 'gpt-5.4' }), row(2, 'response_item', message('fixture')), count(2, 100, 100)];
  const read = () => extractUsageFromTokscale(runAgainstFixture(binPath, home, 'client,session,model', 'codex'));
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${lines.join('\n')}\n`);
    const before = read();
    const tracker = createLiveTokenRateTracker({ now: () => 0 });
    tracker.reset({ ...before, timedTokens: 0, timedOutputTokens: 0, timedDurationMs: 0, modelThroughput: {} });
    tracker.observe(before);
    assert.equal(tracker.value('speed'), 50);

    fs.appendFileSync(file, `${[
      row(8, 'response_item', message('')), row(8, 'token_usage_record', { usage: usage(4) }), count(8, 104, 4)
    ].join('\n')}\n`);
    const empty = read();
    assert.equal(empty.outputTokens, before.outputTokens + 4, 'empty completion remains billable output');
    assert.equal(empty.timedOutputTokens, before.timedOutputTokens, 'empty completion must not create a speed sample');
    assert.equal(empty.timedDurationMs, before.timedDurationMs);
    tracker.observe(empty);
    assert.equal(tracker.value('speed'), 50, 'empty completion must not replace the previous useful rate');

    fs.appendFileSync(file, `${[
      row(14, 'response_item', message('ok')), row(14, 'token_usage_record', { usage: usage(3) }), count(14, 107, 3)
    ].join('\n')}\n`);
    const short = read();
    tracker.observe(short);
    assert.equal(tracker.value('speed'), 0.5, 'genuine short output is eligible even below 1 tok/s');
    assert.equal(short.outputTokens, before.outputTokens + 7);
    assert.deepEqual(read(), short, 'unchanged warm scan must not manufacture another delta');

    fs.appendFileSync(file, `${[
      JSON.stringify({ type: 'response_item', payload: { type: 'function_call', call_id: 'untimed-tool' } }),
      row(20, 'response_item', message('')), row(20, 'token_usage_record', { usage: usage(4) }), count(20, 111, 4)
    ].join('\n')}\n`);
    const tool = read();
    assert.equal(tool.timedOutputTokens, short.timedOutputTokens + 4, 'untimed tool evidence prevents empty-completion classification');
    assert.equal(tool.timedDurationMs, short.timedDurationMs + 6000);
    tracker.observe(tool);
    assert.equal(tracker.value('speed'), 4 / 6);

    fs.appendFileSync(file, `${[
      row(20.02, 'turn_context', { model: 'gpt-5.4' }),
      row(20.03, 'response_item', { type: 'function_call', call_id: 'fast-turn-tool' }),
      row(21.01, 'response_item', message('')), row(21.01, 'token_usage_record', { usage: usage(4) }), count(21.01, 115, 4)
    ].join('\n')}\n`);
    const fast = read();
    assert.equal(fast.outputTokens, tool.outputTokens + 4);
    assert.equal(fast.timedOutputTokens, tool.timedOutputTokens + 4, 'an explicit new turn must retain tool evidence inside the old flush window');
    assert.equal(fast.timedDurationMs, tool.timedDurationMs + 990);
    tracker.observe(fast);
    assert.equal(tracker.value('speed'), 4 / 0.99);

    fs.appendFileSync(file, `${[
      row(21.03, 'response_item', { type: 'function_call', call_id: 'old-flush-tool' }),
      row(27.01, 'response_item', message('')), row(27.01, 'token_usage_record', { usage: usage(4) }), count(27.01, 119, 4)
    ].join('\n')}\n`);
    const stale = read();
    assert.equal(stale.outputTokens, fast.outputTokens + 4);
    assert.equal(stale.timedOutputTokens, fast.timedOutputTokens, 'without a new turn, old flush evidence must remain suppressed');
    assert.equal(stale.timedDurationMs, fast.timedDurationMs);

    fs.appendFileSync(file, `${[
      row(33.01, 'response_item', message('')),
      row(33.01, 'event_msg', { type: 'token_count', info: { total_token_usage: usage(123) } })
    ].join('\n')}\n`);
    const totalOnly = read();
    assert.equal(totalOnly.outputTokens, stale.outputTokens + 4);
    assert.equal(totalOnly.timedOutputTokens, stale.timedOutputTokens, 'total-only usage must also exclude an empty speed sample');
    assert.equal(totalOnly.timedDurationMs, stale.timedDurationMs);
    tracker.observe(totalOnly);
    assert.equal(tracker.value('speed'), 4 / 0.99);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

// Exercise the same growing journal through both the scanner and saved History.
function verifyVibeArchiveContract(binPath) {
  const assert = require('node:assert/strict');
  const { captureDailyHistoryArchive, graphFromDailyHistoryArchive } = require('../src/shared/dailyHistoryArchive');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-vibe-archive-'));
  const env = hermeticEnv(home);
  const id = '019e1e27-6f8e-73cb-b0eb-78da684e5111';
  const session = path.join(home, '.vibe/logs/session/unified', id);
  const journal = path.join(session, 'journal/0000000000000001.jsonl');
  const call = sequence => ({ sequence, type: 'action_result', payload: { result: {
    type: 'completion_succeeded', result: { usage: { input_tokens: 1200, output_tokens: 200 } }
  } } });
  const envelope = (sequence, date, calls) => ({ sequence, type: 'projection_delta', payload: { delta: [{
    op: 'set_envelope', state: { session: { updatedAt: Date.parse(date + 'T12:00:00Z'), tokenUsage: {
      inputTokens: 1200 * calls, outputTokens: 200 * calls, totalTokens: 1400 * calls
    } } }
  }] } });
  const run = args => {
    const result = spawnSync(binPath, ['--offline', ...args, '--home', home, '--client', 'vibe', '--bucket-timezone', 'UTC', '--no-spinner'], { env, encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    return JSON.parse(result.stdout);
  };
  const first = '2026-11-28', second = '2026-11-30', third = '2026-12-01';
  let archive = {};
  const scan = (date, records, total, expectedDays) => {
    const end = date + 'T12:00:00Z';
    fs.writeFileSync(path.join(session, 'meta.json'), JSON.stringify({ session_id: id, end_time: end }));
    fs.appendFileSync(journal, records.map(record => JSON.stringify(record) + '\n').join(''));
    fs.utimesSync(journal, new Date(end), new Date(end));
    assert.equal(extractUsageFromTokscale(run(['--json', '--group-by', 'client,workspace,session,model'])).totalTokens, total);
    const bounded = run(['--json', '--group-by', 'client,workspace,session,model', '--since', first, '--until', date]);
    assert.equal(extractUsageFromTokscale(bounded).totalTokens, expectedDays.reduce((sum, entry) => sum + entry[1], 0));
    const options = { todayKey: date, timeZone: 'UTC' };
    archive = JSON.parse(JSON.stringify(captureDailyHistoryArchive(archive, run(['graph']), options)));
    const replay = graphFromDailyHistoryArchive([], archive, options);
    assert.deepEqual(replay.contributions.map(day => [day.date, day.clients.reduce((sum, row) => sum + row.tokens.input + row.tokens.output, 0)]), expectedDays);
  };
  try {
    fs.mkdirSync(path.dirname(journal), { recursive: true });
    scan(first, [call(1), envelope(2, first, 1)], 1400, [[first, 1400]]);
    scan(second, [call(3)], 2800, [[first, 1400]]);
    scan(third, [call(4)], 4200, [[first, 1400]]);
    const settledDays = [[first, 1400], [second, 1400], [third, 1400]];
    scan(third, [envelope(5, second, 2), envelope(6, third, 3)], 4200, settledDays);
    scan(third, [], 4200, settledDays);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function verifyReportTimezoneContract(binPath) {
  const assert = require('node:assert/strict');
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tm-timezone-contract-'));
  const env = hermeticEnv(home);
  env.TZ = 'Asia/Taipei';
  // With --home, Tokscale reads the supplied home's platform settings path.
  const configDir = process.platform === 'win32'
    ? path.join(env.APPDATA, 'tokscale')
    : env.TOKSCALE_CONFIG_DIR;
  fs.mkdirSync(configDir, { recursive: true });
  const settingsPath = path.join(configDir, 'settings.json');
  const dir = path.join(home, '.claude', 'projects', 'timezone-contract');
  fs.mkdirSync(dir, { recursive: true });
  const rows = [
    ['2026-11-06T14:00:00Z', 100],
    ['2026-11-06T18:00:00Z', 200],
    ['2026-11-07T10:00:00Z', 400]
  ].map(([timestamp, input], index) => ({
    type: 'assistant', timestamp, sessionId: 'timezone-contract', uuid: `tz-${index}`,
    message: { id: `tz-${index}`, role: 'assistant', model: 'claude-sonnet-4-5', usage: { input_tokens: input, output_tokens: 0 } }
  }));
  fs.writeFileSync(path.join(dir, 'timezone-contract.jsonl'), `${rows.map(row => JSON.stringify(row)).join('\n')}\n`);
  const run = args => {
    const result = spawnSync(binPath, ['--offline', ...args, '--client', 'claude', '--home', home, '--no-spinner'], {
      encoding: 'utf8', timeout: 15_000, env
    });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    return JSON.parse(result.stdout);
  };
  try {
    for (const pinnedZone of ['America/Los_Angeles', 'UTC']) {
      const settings = JSON.stringify({ scanner: { bucketTimezone: pinnedZone } });
      fs.writeFileSync(settingsPath, settings);
      const report = ['--json', '--group-by', 'client,workspace,session,model', '--since', '2026-11-07', '--until', '2026-11-07'];
      assert.equal(extractUsageFromTokscale(run(report)).totalTokens, 400, 'saved submission calendar remains the default');
      // The preceding scan warms the source cache: overriding a report must also
      // rebucket cache hits, rather than only freshly parsed records.
      assert.equal(extractUsageFromTokscale(run(['--bucket-timezone', 'Asia/Taipei', ...report])).totalTokens, 600);
      const graph = run(['graph', '--bucket-timezone', 'Asia/Taipei']);
      assert.equal(graph.contributions.find(row => row.date === '2026-11-07').totals.tokens, 600);
      assert.equal(fs.readFileSync(settingsPath, 'utf8'), settings, 'report override never rewrites the saved pin');
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function verifyClaudeCompressedTranscript(binPath) {
  const assert = require('node:assert/strict');
  const { zstdCompressSync } = require('node:zlib');
  const fixtureHome = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tm-claude-compressed-'));
  try {
    const project = path.join(fixtureHome, '.claude', 'projects', 'compressed-contract');
    fs.mkdirSync(project, { recursive: true });
    const transcript = path.join(project, 'compressed-contract.jsonl');
    // Filename-based identity and a row without a dedup key catch both a
    // changed archive session ID and double-counting when the plain copy exists.
    const content = JSON.stringify({
      type: 'assistant', timestamp: '2026-12-01T18:00:00Z',
      message: { model: 'claude-sonnet-4-5', usage: { input_tokens: 100, output_tokens: 50 } }
    }) + '\n';
    const check = (label) => {
      const result = spawnSync(binPath, [
        '--offline', '--json', '--home', fixtureHome, '--client', 'claude',
        '--group-by', 'client,session,model', '--no-spinner'
      ], { encoding: 'utf8', timeout: 15_000, env: hermeticEnv(fixtureHome) });
      assert.equal(result.status, 0, result.stderr || result.error?.message);
      const period = extractUsageFromTokscale(JSON.parse(result.stdout));
      assert.equal(period.totalTokens, 150, label);
      assert.deepEqual(Object.keys(period.sessions), ['claude:compressed-contract'], label);
      assert.equal(period.sessions['claude:compressed-contract'].outputTokens, 50, label);
    };
    fs.writeFileSync(transcript + '.zst', zstdCompressSync(Buffer.from(content)));
    check('compressed-only transcript');
    fs.writeFileSync(transcript, content);
    check('plain and compressed copies');
  } finally {
    fs.rmSync(fixtureHome, { recursive: true, force: true });
  }
}

// Never probe a real desktop login or contact Cursor during validation.
function verifyCursorCommands(binPath) {
  const commands = [['sync', ['--stored-only', '--billing-since']]];
  if (process.platform === 'darwin') commands.push(['import-desktop', []]);
  for (const [command, flags] of commands) {
    const result = spawnSync(binPath, ['cursor', command, '--help'], { encoding: 'utf8', timeout: 15000 });
    if (result.status !== 0 || !flags.every(flag => result.stdout.includes(flag))) {
      throw new Error(`Bundled Tokscale lacks the managed Cursor ${command} command or required options`);
    }
  }
}

function main() {
  const manifest = loadManifest();
  const isUpstream = manifestMode(manifest) === 'upstream';
  const { key, entry } = resolveManifestEntry(manifest);
  const binPath = resolveTargetBinPath(entry);
  if (!fs.existsSync(binPath)) {
    throw new Error(
      isUpstream
        ? `No binary at ${binPath} for ${key} — is the tokscale npm dependency installed?`
        : `No binary at ${binPath} for ${key} — run ensure-vendored-tokscale.js first`
    );
  }

  // Parse the collector option without contacting a running IDE.
  const syncHelp = spawnSync(binPath, ['antigravity', 'sync', '--budget-ms', '25000', '--help'], {
    encoding: 'utf8', timeout: 15_000
  });
  if (syncHelp.status !== 0 || !syncHelp.stdout.includes('--budget-ms')) {
    throw new Error('Bundled Tokscale lacks the Antigravity sync checkpoint budget');
  }
  verifyCursorCommands(binPath);
  verifyVibeArchiveContract(binPath);
  verifyReportTimezoneContract(binPath);
  verifyClaudeCompressedTranscript(binPath);
  verifyKimiTimingContracts(binPath);
  verifyGooseScannerContract(binPath);
  verifyBuddyTimingContract(binPath);
  verifyCodexOutputRateContract(binPath);

  const home = writeFixtureHome();
  try {
    const parsed = runAgainstFixture(binPath, home);
    assertExpected(parsed);
    if (isUpstream) {
      assertGroupByRejected(spawnFixture(binPath, home, SESSION_GROUP_BY));
    } else {
      assertSessionMetadata(runAgainstFixture(binPath, home, SESSION_GROUP_BY));
    }
    for (const contract of applicableTokenContracts()) {
      for (let scan = 0; scan < (['qoder', 'qodercn'].includes(contract.client) ? 2 : 1); scan += 1) {
        assertTokenContract(runAgainstFixture(binPath, home, 'client,session,model', contract.scanClient || contract.client), contract);
      }
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }

  for (const contract of DSH_MODEL_CONTRACT_CASES) {
    const modelHome = writeFixtureHome(contract);
    try {
      const parsed = runAgainstFixture(binPath, modelHome);
      assertExpected(parsed, { ...EXPECTED, model: contract.expectedModel });
      const period = extractUsageFromTokscale(parsed);
      if (period.totalTokens !== 2910 || period.clientOutputs.dsh !== 25) throw new Error('DSH model attribution changed token accounting');
    } finally { fs.rmSync(modelHome, { recursive: true, force: true }); }
  }

  console.log(
    `Verified ${isUpstream ? 'npm-installed' : 'vendored'} tokscale (${key}): Goose ledger/legacy/path/WAL contracts, DSH and ${applicableTokenContracts().length} tracked-client token contract fixture(s) applicable to ${process.platform} parse correctly, and ${isUpstream ? `'${SESSION_GROUP_BY}' is rejected as the collector's fallback expects` : 'the joined grouping reports session and workspace metadata'}.`
  );
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`verify-vendored-tokscale failed: ${error.message}`);
    process.exit(1);
  }
}

module.exports = { main, verifyVibeArchiveContract, TOKEN_CONTRACT_CASES, KIMI_NATIVE_TIMING_CONTRACT, KIMI_UNTIMED_CONTRACT_CASES, DSH_MODEL_CONTRACT_CASES, applicableTokenContracts, writeFixtureHome, assertExpected, assertTokenContract, hermeticEnv, verifyKimiTimingContracts, verifyGooseScannerContract, verifyCodexOutputRateContract, verifyReportTimezoneContract, verifyClaudeCompressedTranscript };
