'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { switchAntigravityAccount } = require('../../src/shared/providers/antigravity/cliQuota');
const createWindows = require('../../src/electron/renderer/providers/antigravity/windows');
const accountIdentity = require('../../src/electron/renderer/accountIdentity');

const target = 'second@example.com';
test('only enabled local Antigravity rows get their own account control', () => {
  const account = { id: 'two', enabled: true, accountEmail: target };
  const control = {};
  const owner = createWindows({ accountIdentity, antigravityControl: control,
    settings: () => ({ antigravityManagedAccounts: [account] }) });
  const row = { provider: 'antigravity', accountEmail: target };
  const options = provider => owner.accountControlOptions(provider, { accountRow: true });
  assert.deepEqual(options(row), { control, switchAccount: account });
  assert.equal(options({ ...row, source: 'remote' }), null);
  assert.equal(options({ ...row, accountEmail: 'unknown@example.com' }), null);
  account.enabled = false;
  assert.equal(options(row), null);
});

test('CLI sign-in verifies the selected identity without exposing process output', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, process.platform === 'win32' ? 'agy.exe' : 'agy'), '');
  const calls = [];
  let current = 'first@example.com';
  let selected = current;
  const deps = {
    env: { PATH: dir },
    execFile(command, args, options, callback) {
      calls.push(args.join(' '));
      if (args.length === 1) {
        if (!selected) callback(new Error('private login details'));
        else { current = selected; callback(null, ''); }
      } else callback(null, args[0] === 'help' ? '--status' : `Signed in as ${current} (Google OAuth).`);
      return {};
    }
  };
  const run = () => switchAntigravityAccount(target, deps);
  assert.equal((await run()).reason, 'mismatch');
  selected = null;
  assert.deepEqual(await run(), { ok: false, reason: 'failed' });
  selected = target;
  assert.deepEqual(await run(), { ok: true, email: target });
  calls.length = 0;
  assert.equal((await run()).ok, true);
  assert.ok(!calls.includes('login'));
});

test('macOS selector verifies both directions, rolls back failures and leaves unfamiliar markers alone',
  { skip: process.platform === 'win32' }, async t => {
    const { selectExistingSession } = require('../../src/electron/providers/antigravity/sessionSelector');
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-selector-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const marker = path.join(directory, 'antigravity-unified-session');
    const first = 'first@example.com';
    const deps = {
      directory,
      emailFor: async slot => slot === 'antigravity' ? first : target,
      current: async () => fs.existsSync(marker) ? target : first
    };
    assert.equal(await selectExistingSession('other@example.com', deps), null);
    assert.equal((await selectExistingSession(target, deps)).ok, true);
    assert.equal(fs.statSync(marker).mode & 0o777, 0o600);
    assert.equal((await selectExistingSession(first, { ...deps, current: async () => target })).ok, false);
    assert.equal(fs.existsSync(marker), true);
    assert.equal((await selectExistingSession(first, deps)).ok, true);
    assert.equal(fs.existsSync(marker), false);
    assert.equal((await selectExistingSession(target, { ...deps, current: async () => first })).ok, false);
    assert.equal(fs.existsSync(marker), false);
    fs.writeFileSync(marker, 'unknown');
    assert.equal((await selectExistingSession(target, deps)).ok, false);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'unknown');
  });
