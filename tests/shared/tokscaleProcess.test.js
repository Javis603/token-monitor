'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { EventEmitter, getEventListeners } = require('node:events');
const test = require('node:test');
const { spawnTokscaleHelp, spawnTokscaleJson } = require('../../src/shared/tokscaleProcess');

const command = { bin: 'node', prefixArgs: ['tokscale.js'], env: { ELECTRON_RUN_AS_NODE: '1' } };

function mockProcess(t) {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(), stderr: new EventEmitter(), kill: t.mock.fn(() => true)
  });
  const spawn = t.mock.method(childProcess, 'spawn', () => child);
  return { child, spawn };
}

test('Tokscale scans keep the command prefix, environment and JSON after a startup message', async t => {
  const { child, spawn } = mockProcess(t);
  const controller = new AbortController();
  const result = spawnTokscaleJson(['--today'], 5000, command, controller.signal);
  assert.deepEqual(spawn.mock.calls[0].arguments, ['node', ['tokscale.js', '--today'], {
    env: command.env, windowsHide: true
  }]);
  child.stdout.emit('data', Buffer.from('starting\n{"entries":'));
  child.stdout.emit('data', Buffer.from('[]}'));
  child.emit('close', 0);
  assert.deepEqual(await result, { entries: [] });
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('Tokscale help reads supported clients from either pipe and ignores a scan signal', async t => {
  const { child, spawn } = mockProcess(t);
  const result = spawnTokscaleHelp(command, { signal: AbortSignal.abort() });
  assert.deepEqual(spawn.mock.calls[0].arguments[1], ['tokscale.js', '--help']);
  child.stdout.emit('data', Buffer.from('--client <CLIENT>'));
  child.stderr.emit('data', Buffer.from('[possible values: codex, claude]'));
  child.emit('close', 0);
  assert.deepEqual(await result, new Set(['codex', 'claude']));
  assert.equal(child.kill.mock.callCount(), 0);
});

test('Amp sync keeps a bounded diagnostic and partial export JSON on failure', async t => {
  const { child, spawn } = mockProcess(t);
  const partial = { complete: false, exported: 1, remaining: 2 };
  const stderr = 'x'.repeat(64 * 1024 - 2);
  const result = spawnTokscaleJson(['amp', 'sync'], 5000, command, undefined, { readErrorJson: true, killTree: true });
  assert.equal(Boolean(spawn.mock.calls[0].arguments[2].detached), process.platform !== 'win32');
  child.stderr.emit('data', Buffer.from(stderr));
  child.stderr.emit('data', Buffer.from('end'));
  child.stdout.emit('data', Buffer.from(JSON.stringify(partial)));
  child.emit('close', 1);
  await assert.rejects(result, error => {
    assert.equal(error.tokscaleExitCode, 1);
    assert.equal(error.tokscaleStderr, stderr + 'en');
    assert.deepEqual(error.tokscaleJson, partial);
    return true;
  });
});

test('Tokscale rejection preserves the exit code and raw stderr for the capability retry', async t => {
  const { child } = mockProcess(t);
  const result = spawnTokscaleJson(['--client', 'unknown'], 5000, command);
  child.stdout.emit('data', Buffer.from('{"ignored":true}'));
  child.stderr.emit('data', Buffer.from('unknown --client\n'));
  child.emit('close', 2);
  await assert.rejects(result, error => {
    assert.equal(error.message, 'tokscale exited with code 2: unknown --client');
    assert.equal(error.tokscaleExitCode, 2);
    assert.equal(error.tokscaleStderr, 'unknown --client\n');
    assert.equal('tokscaleJson' in error, false);
    return true;
  });
});

test('DeepTutor unavailability rejects even after the stderr cap and across chunks', async t => {
  const { child } = mockProcess(t);
  const result = spawnTokscaleJson(['--client', 'claude,deeptutor'], 5000, command);
  child.stdout.emit('data', Buffer.from('{"entries":[]}'));
  child.stderr.emit('data', Buffer.from('x'.repeat(64 * 1024) + '\nTOKSCALE_DEEP'));
  child.stderr.emit('data', Buffer.from('TUTOR_STATUS=unavailable\r\n'));
  child.emit('close', 0);
  await assert.rejects(result, /DeepTutor usage is unavailable/);
});

test('cancelled scans skip spawning or drain until close without decoding late output', async t => {
  const { child, spawn } = mockProcess(t);
  const reason = new Error('collector replaced');
  await assert.rejects(spawnTokscaleJson([], 5000, command, AbortSignal.abort(reason)), error => error === reason);
  assert.equal(spawn.mock.callCount(), 0);
  const controller = new AbortController();
  const result = spawnTokscaleJson([], 5000, command, controller.signal);
  controller.abort(reason);
  assert.deepEqual(child.kill.mock.calls.map(call => call.arguments), [['SIGTERM']]);
  const late = { toString: () => assert.fail('late output was decoded') };
  child.stdout.emit('data', late);
  child.stderr.emit('data', late);
  child.emit('error', new Error('termination in progress'));
  child.emit('close', null);
  await assert.rejects(result, error => error === reason);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('Tokscale preserves workspace identities when UTF-8 characters span stdout chunks', async t => {
  const { child } = mockProcess(t);
  const result = spawnTokscaleJson(['--today'], 5000, command);
  const report = { entries: [{ workspaceKey: '專案/開發', workspaceLabel: '📁 café' }] };
  for (const byte of Buffer.from(JSON.stringify(report))) {
    child.stdout.emit('data', Buffer.from([byte]));
  }
  child.emit('close', 0);
  assert.deepEqual(await result, report);
});

test('failed exports decode stdout and stderr independently and flush incomplete UTF-8 on close', async t => {
  const { child } = mockProcess(t);
  const result = spawnTokscaleJson(['amp', 'sync'], 5000, command, undefined, { readErrorJson: true });
  const report = { complete: false, workspace: '資料' };
  const json = Buffer.from(JSON.stringify(report));
  const split = json.indexOf('資') + 1;
  const diagnostic = Buffer.from('同步失敗');
  child.stdout.emit('data', json.subarray(0, split));
  child.stderr.emit('data', diagnostic.subarray(0, 2));
  child.stdout.emit('data', json.subarray(split));
  child.stderr.emit('data', diagnostic.subarray(2, -1));
  child.emit('close', 1);
  await assert.rejects(result, error => {
    assert.deepEqual(error.tokscaleJson, report);
    assert.equal(error.tokscaleStderr, '同步失\uFFFD');
    return true;
  });
});
