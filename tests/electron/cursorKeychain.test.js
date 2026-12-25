'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const auth = require('../../src/shared/providers/cursor/auth');
const { createCursorKeychain } = require('../../src/electron/providers/cursor/keychain');
const { createCursorAccountService } = require('../../src/electron/providers/cursor/accountService');
const { withCursorLifecycle } = require('../../src/shared/providers/cursor/lifecycle');

async function desktop(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-keychain-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const calls = [];
  const options = {
    home, platform: 'darwin', token: 'cursor-safe-storage:v1:first',
    sqlite: { DatabaseSync: class {
      prepare() { return { get: () => ({ value: options.token }) }; }
      close() {}
    } },
    async runSubcommand(args, { signal, timeoutMs }) {
      assert.deepEqual(args, ['import-desktop']);
      assert.equal(timeoutMs, 60_000);
      calls.push(signal);
      await options.prompt?.();
      return JSON.stringify({ accountId: 'user_TEST' });
    }
  };
  const [file] = auth.cursorDesktopStateCandidates(options);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  await auth.runCursorLogin('user_TEST::fixture', { home });
  return { options, calls, keychain: createCursorKeychain(options) };
}

test('only explicit macOS opt-in can start access, and a restart reuses unchanged consent', async t => {
  const { options, calls, keychain } = await desktop(t);
  for (const platform of ['win32', 'linux']) {
    assert.equal(await createCursorKeychain({ ...options, platform }).refresh(true), false);
  }
  assert.equal(await keychain.refresh(), false);
  assert.equal(calls.length, 0);
  for (const invalid of ['{', '{"generation":"old-preview"}']) {
    fs.writeFileSync(auth.consentPath(options), invalid);
    assert.equal(keychain.enabled(), false);
    assert.equal(await keychain.refresh(true), true);
  }
  const restarted = createCursorKeychain(options);
  assert.equal(restarted.enabled(), true);
  await restarted.refresh();
  assert.equal(calls.length, 2);
  assert.deepEqual(auth.readCursorDesktopSignIn(options), { state: 'signed-in', userId: 'user_TEST' });
  assert.ok(!fs.readFileSync(auth.consentPath(options), 'utf8').includes(options.token));
  restarted.disable();
  assert.equal(auth.readActiveAccount(options).id, 'user_TEST');
  assert.equal(restarted.enabled(), false);
});

test('overlapping settings and worker requests share one prompt and revocation wins', async t => {
  const { options, calls, keychain } = await desktop(t);
  for (const explicit of [true, false]) {
    if (!explicit) {
      options.prompt = null;
      await keychain.refresh(true);
      options.token += '-rotated';
    }
    const gate = Promise.withResolvers();
    options.prompt = () => gate.promise;
    const before = calls.length;
    const importing = keychain.refresh(explicit);
    assert.equal(keychain.enabled(), true);
    assert.equal(auth.keychainConsent(options), null);
    await keychain.refresh(true);
    await keychain.refresh();
    assert.equal(calls.length, before + 1);
    keychain.disable();
    assert.equal(calls.at(-1).aborted, true);
    assert.equal(keychain.enabled(), false);
    gate.resolve();
    assert.equal(await importing, false);
    assert.equal(keychain.enabled(), false);
  }
});

test('login rotation requests a targeted sync once and denial requires manual retry', async t => {
  const { options, calls, keychain } = await desktop(t);
  let syncs = 0;
  const service = createCursorAccountService({ keychain, queueLimitInvalidation() {}, refreshUsage() { syncs++; } });
  await service.refreshKeychain();
  assert.equal(calls.length, 0);
  assert.deepEqual(await service.setKeychainEnabled(true), { ok: true });
  options.token += '-new';
  await service.refreshKeychain();
  await service.refreshKeychain();
  assert.equal(syncs, 2);
  assert.equal(auth.readCursorDesktopSignIn(options).state, 'signed-in');
  options.token += '-changed';
  options.prompt = () => { throw new Error('denied'); };
  await service.refreshKeychain();
  await service.refreshKeychain();
  assert.equal(keychain.enabled(), false);
  assert.equal(calls.length, 3);
  options.prompt = null;
  assert.deepEqual(await service.setKeychainEnabled(true), { ok: true });
  assert.equal(syncs, 3);
});

test('queued import reads the current login and a switch during the prompt leaves access off', async t => {
  const { options, keychain } = await desktop(t);
  const gate = Promise.withResolvers();
  const blocked = withCursorLifecycle(() => gate.promise);
  const importing = keychain.refresh(true);
  options.token += '-while-queued';
  gate.resolve();
  await blocked;
  assert.equal(await importing, true);
  assert.equal(auth.readCursorDesktopSignIn(options).state, 'signed-in');
  options.token += '-new';
  options.prompt = () => { options.token += '-during-import'; };
  assert.equal(await keychain.refresh(), false);
  assert.equal(keychain.enabled(), false);
});

test('removing the linked account revokes permission and re-adding an external logout cannot revive it', async t => {
  const { options, keychain } = await desktop(t);
  await keychain.refresh(true);
  keychain.disable('other');
  assert.equal(keychain.enabled(), true);
  keychain.disable('user_TEST');
  assert.equal(keychain.enabled(), false);
  await keychain.refresh(true);
  fs.unlinkSync(auth.credentialsPath(options.home));
  assert.equal(keychain.enabled(), false);
  await auth.runCursorLogin('user_TEST::new', options);
  assert.equal(keychain.enabled(), false);
});

test('explicit retry waits for revoked import cleanup and remains revocable', async t => {
  const { options, calls, keychain } = await desktop(t);
  await keychain.refresh(true);
  options.token += '-rotated';
  const cleanup = Promise.withResolvers();
  const retryPrompt = Promise.withResolvers();
  options.prompt = () => cleanup.promise;
  const background = keychain.refresh();
  keychain.disable();
  options.prompt = () => retryPrompt.promise;
  const retry = keychain.refresh(true);
  assert.equal(calls.length, 2);
  cleanup.resolve();
  assert.equal(await background, false);
  assert.equal(calls.length, 3);
  assert.equal(keychain.enabled(), true);
  assert.equal(await keychain.refresh(), false);
  retryPrompt.resolve();
  assert.equal(await retry, true);
  assert.ok(auth.keychainConsent(options));
});

test('only removing the linked account cancels a retry queued behind revocation', async t => {
  const { options, calls, keychain } = await desktop(t);
  await keychain.refresh(true);
  options.token += '-rotated';
  const cleanup = Promise.withResolvers();
  options.prompt = () => cleanup.promise;
  const background = keychain.refresh();
  keychain.disable();
  const retry = keychain.refresh(true);
  keychain.disable('other');
  assert.equal(keychain.enabled(), true);
  keychain.disable('user_TEST');
  cleanup.resolve();
  await background;
  await assert.rejects(retry, { name: 'AbortError' });
  assert.equal(calls.length, 2);
  assert.equal(keychain.enabled(), false);
});
