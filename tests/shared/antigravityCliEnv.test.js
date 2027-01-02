'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { readAntigravityCliEmail, readAntigravityCliQuota } = require('../../src/shared/providers/antigravity/cliQuota');

test('Antigravity CLI quota strips inherited agent override on macOS while preserving explicit deps.env overrides', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-agy-agent-env-'));
  fs.writeFileSync(path.join(dir, 'agy'), '');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const savedKeys = ['PATH', 'Path', 'ANTIGRAVITY_AGENT', 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE', 'HTTPS_PROXY'];
  const savedEnv = Object.fromEntries(savedKeys.map(key => [key, Object.getOwnPropertyDescriptor(process.env, key)]));
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  process.env.PATH = dir;
  process.env.ANTIGRAVITY_AGENT = '1';
  process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1';
  process.env.HTTPS_PROXY = 'http://127.0.0.1:7890';
  t.after(() => {
    if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
    for (const [key, desc] of Object.entries(savedEnv)) {
      if (desc) Object.defineProperty(process.env, key, desc);
      else delete process.env[key];
    }
  });

  const report = JSON.stringify({
    status: 'SUCCESS',
    num_turns: 0,
    command: { data: { groups: [{ name: 'Gemini Models', buckets: [{ window: 'weekly', remaining_fraction: 0.8 }] }] } }
  });
  const seen = [];
  const execFile = (_command, args, options, callback) => {
    seen.push({ args, env: options.env });
    if (args[0] === '--version') queueMicrotask(() => callback(null, '1.5.29'));
    else if (args[0] === 'help') queueMicrotask(() => callback(null, 'Usage: agy login\n  --status'));
    else if (args[0] === 'login') queueMicrotask(() => callback(null, 'Signed in as dev@example.com (Google OAuth).'));
    else queueMicrotask(() => callback(null, report));
    return { kill: () => {} };
  };

  let resolvedInput;
  const resolveLimitsCliEnv = async (env) => {
    resolvedInput = env;
    return { ...env, HTTP_PROXY: 'http://127.0.0.1:7891' };
  };
  const reading = await readAntigravityCliQuota({ execFile, resolveLimitsCliEnv });
  assert.equal(reading.sourceDetail, 'cli');
  assert.equal(reading.accountEmail, 'dev@example.com');
  assert.equal(Object.prototype.hasOwnProperty.call(resolvedInput, 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE'), false);
  assert.equal(process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1', 'process.env must remain unchanged');
  assert.ok(seen.length >= 3);
  for (const call of seen) {
    assert.equal(Object.prototype.hasOwnProperty.call(call.env, 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE'), false, call.args.join(' '));
    assert.equal(call.env.HTTPS_PROXY, 'http://127.0.0.1:7890');
    assert.equal(call.env.HTTP_PROXY, 'http://127.0.0.1:7891');
  }

  seen.length = 0;
  const email = await readAntigravityCliEmail({ execFile });
  assert.equal(email, 'dev@example.com');
  for (const call of seen) {
    assert.equal(Object.prototype.hasOwnProperty.call(call.env, 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE'), false);
  }

  // Explicit caller-provided deps.env must keep AGY_CLI_FORCE_FILE_TOKEN_STORAGE intact.
  seen.length = 0;
  const explicitEnv = { PATH: dir, ANTIGRAVITY_AGENT: '1', AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' };
  const isolated = await readAntigravityCliQuota({ execFile, env: explicitEnv });
  assert.equal(isolated.sourceDetail, 'cli');
  for (const call of seen) {
    assert.equal(call.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1', 'explicit deps.env override must stay intact');
  }
});
