'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { createCollectionEngine } = require('../../src/shared/engine');

const request = { clients: 'claude,catpaw,qodercn,mimo', commandTimeoutMs: 1000 };
const windows = [{ name: 'today', since: '2026-01-01', until: '2026-01-01' }];

function rejectCommand(t, code, stderr) {
  return t.mock.method(childProcess, 'spawn', () => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(), stderr: new EventEmitter()
    });
    setImmediate(() => {
      child.stderr.emit('data', Buffer.from(stderr));
      child.emit('close', code);
    });
    return child;
  });
}

for (const operation of ['scan', 'graph']) {
  test(`${operation} surfaces a rejected client without probing, filtering or retrying`, async t => {
    const stderr = "error: invalid value 'catpaw' for '--client <CLIENTS>'\n  [possible values: claude]";
    const spawn = rejectCommand(t, 2, stderr);
    const engine = createCollectionEngine();
    const input = operation === 'scan' ? { ...request, flags: ['--today'] } : request;
    await assert.rejects(engine[operation](input), { tokscaleExitCode: 2, tokscaleStderr: stderr });
    assert.equal(spawn.mock.callCount(), 1);
    const args = spawn.mock.calls[0].arguments[1];
    assert.equal(args[args.indexOf('--client') + 1], 'claude,catpaw,qodercn,micode,micode-desktop');
  });
}

test('a rejected workspace grouping fails the scan without downgrading Projects', async t => {
  const stderr = "Error: Invalid group-by value: 'client,workspace,session,model'.";
  const spawn = rejectCommand(t, 1, stderr);
  const engine = createCollectionEngine();
  await assert.rejects(engine.scan({ ...request, windows }), { tokscaleExitCode: 1, tokscaleStderr: stderr });
  assert.equal(spawn.mock.callCount(), 1);
});

test('an override cannot turn a failed windowed report into a serial retry', async t => {
  const resolver = require('../../src/shared/engine/resolver');
  t.mock.method(resolver, 'resolvePlatformBinary', () => ({ source: 'override', path: process.execPath }));
  const stderr = "error: invalid value for --since\nUsage: tm-engine --window <WINDOW> --client <CLIENTS>";
  const spawn = rejectCommand(t, 2, stderr);
  const engine = createCollectionEngine();
  await assert.rejects(engine.scan({ ...request, windows }), { tokscaleExitCode: 2, tokscaleStderr: stderr });
  assert.equal(spawn.mock.callCount(), 1);
  assert.equal(spawn.mock.calls[0].arguments[0], process.execPath);
});

test('empty filters never expand into an unfiltered report or graph', async t => {
  const spawn = t.mock.method(childProcess, 'spawn', () => assert.fail('unexpected spawn'));
  const engine = createCollectionEngine();
  const empty = { ...request, clients: ' , ' };
  assert.deepEqual(await engine.scan(empty), { entries: [] });
  assert.deepEqual(await engine.scan({ ...empty, windows }), { today: { entries: [] } });
  assert.deepEqual(await engine.graph(empty), { contributions: [] });
  assert.equal(spawn.mock.callCount(), 0);
});
