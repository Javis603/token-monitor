'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { readGrokAgentHostView } = require('../../src/shared/providers/grok/agentHostUsage');
const { isRunningSession } = require('../../src/shared/sessionLive');
const { localDayKey, parseGraphResult } = require('../../src/shared/history');

const PARENT = '6c814cc9-2531-4cdb-8e66-fd0233a3479c';
const CHILD = '51ca7d80-35b7-45a1-943a-b97190ffedf4';
const LIVE = '52eef872-e3b5-4a6d-8d64-1ea6885a5daa';

function writeSession(root, id, files) {
  const dir = path.join(root, 'agent-host', 'sessions', id);
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, value] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), typeof value === 'string' ? value : JSON.stringify(value));
  }
  return dir;
}

function block(input, cacheRead, output, reasoning) {
  return {
    inputTokens: input,
    outputTokens: output,
    cachedReadTokens: cacheRead,
    cacheCreationTokens: 0,
    reasoningTokens: reasoning,
    totalTokens: input + output
  };
}

test('agent-host usage becomes a grok session without double-counting cache or embedded child turns', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-grok-host-'));
  const now = new Date(2026, 11, 3, 19, 30, 0);
  const ended = new Date(2026, 11, 3, 19, 0, 0).toISOString();
  const childBlock = block(400, 300, 50, 30);
  const ownBlock = block(600, 500, 50, 10);
  writeSession(path.join(home, '.grok'), PARENT, {
    'meta.json': {
      schemaVersion: 1,
      sessionId: PARENT,
      createdAtMs: now.getTime() - 60_000,
      updatedAtMs: now.getTime(),
      title: 'Fix the live session   list',
      isArchived: false,
      workspacePaths: ['C:\\work\\clipper']
    },
    'grok-last-active-at': new Date(now.getTime() - 60_000).toISOString(),
    'usage.json': {
      sessionId: PARENT,
      updatedAt: ended,
      session: block(1000, 800, 100, 40),
      turns: [
        {
          endedAt: ended,
          turnId: `usage:${CHILD}:1:0:1`,
          primaryModelId: 'grok-4.7',
          ...childBlock,
          modelUsage: { 'grok-4.7': childBlock }
        },
        {
          endedAt: ended,
          turnId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          primaryModelId: 'grok-4.7',
          ...ownBlock,
          modelUsage: { 'grok-4.7': ownBlock }
        }
      ]
    }
  });
  writeSession(path.join(home, '.grok'), CHILD, {
    'meta.json': { schemaVersion: 1, sessionId: CHILD, createdAtMs: now.getTime() - 30_000, title: 'Child' },
    'usage.json': {
      sessionId: CHILD,
      updatedAt: ended,
      turns: [{
        endedAt: ended,
        turnId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        primaryModelId: 'grok-4.7',
        ...childBlock,
        modelUsage: { 'grok-4.7': childBlock }
      }]
    }
  });
  fs.writeFileSync(path.join(home, '.grok', 'active_sessions.json'), JSON.stringify([
    { session_id: PARENT, pid: 1, cwd: 'C:\\work\\clipper', opened_at: ended }
  ]));

  const view = readGrokAgentHostView({
    homeDir: home,
    env: {},
    now,
    projectIdentity: (cwd) => ({ projectId: 'project:clipper', projectLabel: cwd ? 'clipper' : '' })
  });
  const parent = view.allTime.sessions[`grok:${PARENT}`];
  const child = view.allTime.sessions[`grok:${CHILD}`];
  assert.equal(view.allTime.totalTokens, 1100);
  assert.equal(parent.totalTokens, 650);
  assert.equal(child.totalTokens, 450);
  assert.equal(parent.inputTokens + parent.cacheReadTokens + parent.outputTokens, parent.totalTokens);
  assert.equal(parent.inputTokens, 100);
  assert.equal(parent.cacheReadTokens, 500);
  assert.equal(parent.outputTokens, 50);
  assert.equal(parent.reasoningTokens, 10);
  assert.equal(parent.title, 'Fix the live session list');
  assert.equal(parent.projectLabel, 'clipper');
  assert.equal(parent.models['grok-4.7'], 650);
  assert.equal(isRunningSession(parent, now), true);
  assert.equal(view.today.totalTokens, view.allTime.totalTokens);

  const parsed = parseGraphResult(view.graph);
  const day = parsed.contributions.find((row) => row.date === localDayKey(now));
  assert.equal(day.tokens, 1100);
  assert.equal(day.perModel['grok-4.7'].tokens, 1100);
  assert.equal(day.perModel['grok-4.7'].outputTokens, 100);
  assert.equal(day.perModel['grok-4.7'].cacheReadTokens, 800);
  assert.equal(day.tokenComponentsAvailable, true);
  fs.rmSync(home, { recursive: true, force: true });
});

test('an open agent-host session with no flushed usage still appears, and Tokscale ids are not counted twice', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-grok-host-live-'));
  const now = new Date(2026, 11, 3, 19, 40, 0);
  const activeAt = new Date(now.getTime() - 60_000).toISOString();
  writeSession(path.join(home, '.grok'), LIVE, {
    'meta.json': {
      schemaVersion: 1,
      sessionId: LIVE,
      createdAtMs: now.getTime() - 120_000,
      updatedAtMs: now.getTime(),
      title: 'Diagnose the missing session'
    },
    'grok-last-active-at': `${activeAt}\n`
  });
  writeSession(path.join(home, '.grok'), PARENT, {
    'usage.json': {
      sessionId: PARENT,
      updatedAt: activeAt,
      session: block(1000, 800, 100, 40)
    }
  });
  fs.writeFileSync(path.join(home, '.grok', 'active_sessions.json'), JSON.stringify([
    { session_id: LIVE, pid: 2, opened_at: activeAt }
  ]));
  fs.mkdirSync(path.join(home, '.grok', 'agent-host', 'sessions', 'not-a-session'), { recursive: true });
  fs.writeFileSync(path.join(home, '.grok', 'agent-host', 'sessions', 'not-a-session', 'usage.json'), '{}');

  const view = readGrokAgentHostView({
    homeDir: home,
    env: {},
    now,
    nativeSessionIds: new Set([PARENT])
  });
  const live = view.today.sessions[`grok:${LIVE}`];
  assert.equal(view.sessionKeys.includes(`grok:${PARENT}`), false);
  assert.equal(view.allTime.totalTokens, 0);
  assert.ok(live);
  assert.equal(live.totalTokens, 0);
  assert.equal(live.title, 'Diagnose the missing session');
  assert.equal(isRunningSession(live, now), true);
  assert.equal(view.allTime.sessions[`grok:${PARENT}`], undefined);
  fs.rmSync(home, { recursive: true, force: true });
});

test('a native-backed child stays out of the parent, and an empty turns array keeps the session rollup', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-grok-host-owner-'));
  const now = new Date(2026, 11, 3, 19, 30, 0);
  const ended = new Date(2026, 11, 3, 19, 0, 0).toISOString();
  const child = block(400, 300, 50, 30);
  const own = block(600, 500, 50, 10);
  writeSession(path.join(home, '.grok'), PARENT, {
    'usage.json': {
      sessionId: PARENT,
      updatedAt: ended,
      session: block(1000, 800, 100, 40),
      turns: [
        { endedAt: ended, turnId: `usage:${CHILD}:1:0:1`, primaryModelId: 'grok-4.7', ...child, modelUsage: { 'grok-4.7': child } },
        { endedAt: ended, turnId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', primaryModelId: 'grok-4.7', ...own, modelUsage: { 'grok-4.7': own } }
      ]
    }
  });
  writeSession(path.join(home, '.grok'), LIVE, {
    'usage.json': {
      sessionId: LIVE,
      updatedAt: ended,
      session: block(200, 100, 20, 5),
      turns: []
    }
  });
  const view = readGrokAgentHostView({
    homeDir: home,
    env: {},
    now,
    nativeSessionIds: new Set([CHILD])
  });
  assert.equal(view.allTime.sessions[`grok:${CHILD}`], undefined);
  assert.equal(view.allTime.sessions[`grok:${PARENT}`].totalTokens, 650);
  assert.equal(view.allTime.sessions[`grok:${LIVE}`].totalTokens, 220);
  assert.equal(view.allTime.totalTokens, 870);
  fs.rmSync(home, { recursive: true, force: true });
});

test('a broken model split falls back to the turn total, and a legacy sessions path still finds agent-host', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-grok-host-fallback-'));
  const now = new Date(2026, 11, 3, 12, 0, 0);
  const ended = new Date(2026, 11, 3, 11, 0, 0).toISOString();
  const whole = block(600, 500, 50, 10);
  writeSession(path.join(home, '.grok'), PARENT, {
    'usage.json': {
      sessionId: PARENT,
      updatedAt: ended,
      turns: [{
        endedAt: ended,
        turnId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        primaryModelId: 'grok-4.7',
        ...whole,
        modelUsage: { 'grok-4.7': { inputTokens: -1 } }
      }]
    }
  });
  const legacyRoot = path.join(home, '.grok', 'sessions');
  const view = readGrokAgentHostView({
    homeDir: path.join(home, 'elsewhere'),
    env: {},
    now,
    customScanPaths: { grok: [legacyRoot] }
  });
  assert.equal(view.allTime.sessions[`grok:${PARENT}`].totalTokens, 650);
  assert.equal(view.allTime.sessions[`grok:${PARENT}`].models['grok-4.7'], 650);
  fs.rmSync(home, { recursive: true, force: true });
});

test('a model split that only matches the total still falls back to the whole turn', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-grok-host-components-'));
  const now = new Date(2026, 11, 3, 12, 0, 0);
  const ended = new Date(2026, 11, 3, 11, 0, 0).toISOString();
  const whole = block(600, 500, 50, 10);
  writeSession(path.join(home, '.grok'), PARENT, {
    'usage.json': {
      sessionId: PARENT,
      updatedAt: ended,
      turns: [{
        endedAt: ended,
        turnId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        primaryModelId: 'grok-4.7',
        ...whole,
        modelUsage: {
          'grok-4.7': {
            inputTokens: 600,
            outputTokens: 50,
            cachedReadTokens: 0,
            cacheCreationTokens: 0,
            reasoningTokens: 0,
            totalTokens: 650
          }
        }
      }]
    }
  });
  const view = readGrokAgentHostView({ homeDir: home, env: {}, now });
  const session = view.allTime.sessions[`grok:${PARENT}`];
  assert.equal(session.totalTokens, 650);
  assert.equal(session.inputTokens, 100);
  assert.equal(session.cacheReadTokens, 500);
  assert.equal(session.outputTokens, 50);
  assert.equal(session.reasoningTokens, 10);
  fs.rmSync(home, { recursive: true, force: true });
});

test('an empty legacy session directory does not hide agent-host usage', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-grok-host-legacy-'));
  const now = new Date(2026, 11, 3, 12, 0, 0);
  const ended = new Date(2026, 11, 3, 11, 0, 0).toISOString();
  writeSession(path.join(home, '.grok'), PARENT, {
    'usage.json': {
      sessionId: PARENT,
      updatedAt: ended,
      turns: [{
        endedAt: ended,
        turnId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        primaryModelId: 'grok-4.7',
        ...block(600, 500, 50, 10)
      }]
    }
  });
  const legacyDir = path.join(home, '.grok', 'sessions', 'workspace', PARENT);
  fs.mkdirSync(legacyDir, { recursive: true });
  const readView = () => readGrokAgentHostView({ homeDir: home, env: {}, now });
  assert.equal(readView().allTime.sessions[`grok:${PARENT}`].totalTokens, 650);

  const updates = path.join(legacyDir, 'updates.jsonl');
  const writeUpdates = (lines, second) => {
    fs.writeFileSync(updates, lines.map((line) => JSON.stringify(line)).join('\n') + (lines.length ? '\n' : ''));
    const stamp = new Date(2026, 0, 1, 0, 0, second);
    fs.utimesSync(updates, stamp, stamp);
  };
  writeUpdates([], 1);
  assert.equal(readView().allTime.sessions[`grok:${PARENT}`].totalTokens, 650);

  writeUpdates([{
    method: 'session/update',
    params: { update: { sessionUpdate: 'user_message_chunk', text: 'message text without usage' } }
  }], 2);
  assert.equal(readView().allTime.sessions[`grok:${PARENT}`].totalTokens, 650);

  writeUpdates([{
    method: 'session/update',
    params: { update: { sessionUpdate: 'turn_completed', usage: { inputTokens: 1, outputTokens: 0, totalTokens: 1 } } }
  }], 3);
  assert.equal(readView().allTime.sessions[`grok:${PARENT}`], undefined);
  assert.equal(readView().allTime.totalTokens, 0);
  fs.rmSync(home, { recursive: true, force: true });
});

test('a usage-bearing legacy session hides the same agent-host id before the all-time cutoff', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-grok-host-prewindow-'));
  const now = new Date(2026, 11, 3, 12, 0, 0);
  const ended = new Date(2026, 10, 20, 11, 0, 0).toISOString();
  writeSession(path.join(home, '.grok'), PARENT, {
    'usage.json': {
      sessionId: PARENT,
      updatedAt: ended,
      turns: [{
        endedAt: ended,
        turnId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        primaryModelId: 'grok-4.7',
        ...block(600, 500, 50, 10)
      }]
    }
  });
  const legacyDir = path.join(home, '.grok', 'sessions', 'workspace', PARENT);
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.writeFileSync(path.join(legacyDir, 'updates.jsonl'), `${JSON.stringify({
    method: 'session/update',
    params: { update: { sessionUpdate: 'turn_completed', usage: { inputTokens: 650, outputTokens: 0, totalTokens: 650 } } }
  })}\n`);

  const view = readGrokAgentHostView({ homeDir: home, env: {}, now, allTimeSince: '2026-12-01' });
  assert.equal(view.allTime.totalTokens, 0);
  assert.equal(view.graph.contributions.length, 0);
  fs.rmSync(home, { recursive: true, force: true });
});

test('a date-only all-time cutoff uses local midnight', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-grok-host-since-'));
  const now = new Date(2026, 11, 3, 12, 0, 0);
  const previousEvening = new Date(2026, 11, 2, 21, 0, 0).toISOString();
  writeSession(path.join(home, '.grok'), PARENT, {
    'usage.json': {
      sessionId: PARENT,
      updatedAt: previousEvening,
      turns: [{
        endedAt: previousEvening,
        turnId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        primaryModelId: 'grok-4.7',
        ...block(100, 40, 10, 2)
      }]
    }
  });
  const view = readGrokAgentHostView({
    homeDir: home,
    env: {},
    now,
    allTimeSince: '2026-12-03'
  });
  assert.equal(view.allTime.totalTokens, 0);
  fs.rmSync(home, { recursive: true, force: true });
});

test('GROK_HOME selects the agent-host source root', () => {
  const { clientSourceRoots } = require('../../src/shared/clientSources');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-grok-home-'));
  const grokHome = path.join(home, 'custom-grok');
  const roots = clientSourceRoots('grok', { homeDir: home, env: { GROK_HOME: grokHome }, platform: 'win32' });
  const host = roots.grok.find((root) => root.id === 'grok-agent-host');
  assert.equal(host.dir, path.join(grokHome, 'agent-host', 'sessions'));
  fs.rmSync(home, { recursive: true, force: true });
});
