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

async function desktop(t, platform = 'darwin') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-keychain-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const calls = [];
  const options = {
    home, platform, env: { APPDATA: path.join(home, 'Roaming') }, token: 'cursor-safe-storage:v1:first',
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

test('macOS still accepts an existing consent record at its original path', async t => {
  const { options, calls, keychain } = await desktop(t);
  const { id: accountId, createdAt } = auth.readActiveAccount(options);
  const file = path.join(path.dirname(auth.credentialsPath(options.home)), 'token-monitor-cursor-keychain.json');
  const consent = { accountId, createdAt, digest: auth.desktopDigest(options.token) };
  fs.writeFileSync(file, JSON.stringify(consent));
  assert.equal(auth.consentPath(options), file);
  assert.equal(keychain.enabled(), true);
  assert.equal(await keychain.refresh(), false);
  assert.deepEqual(calls, []);
  assert.deepEqual(auth.readCursorDesktopSignIn(options), { state: 'signed-in', userId: accountId });
  keychain.disable();
  assert.equal(fs.existsSync(file), false);
});

test('Windows only imports encrypted Cursor sign-ins after device-local opt-in', async t => {
  const { options, calls, keychain } = await desktop(t, 'win32');
  const { id: accountId, createdAt } = auth.readActiveAccount(options);
  const windowsFile = auth.consentPath(options);
  const macFile = auth.consentPath({ ...options, platform: 'darwin' });
  const expectedConsent = () => ({ accountId, createdAt, digest: auth.desktopDigest(options.token) });
  fs.writeFileSync(macFile, JSON.stringify(expectedConsent()));
  const service = createCursorAccountService({
    keychain,
    auth: {
      ...auth,
      listAccounts: () => [],
      runCursorDiscover: () => auth.runCursorDiscover(options),
      readCursorDesktopSignIn: () => auth.readCursorDesktopSignIn(options)
    },
    getCursorDisabledAccountIds: () => [],
    getCursorManualAccountIds: () => [],
    queueLimitInvalidation() {},
    refreshUsage() {}
  });
  let loginChanges = 0;
  options.onCursorLoginChanged = () => { loginChanges++; };
  assert.deepEqual(await service.status({ discover: true }), {
    loggedIn: false, accounts: [], discoveryNotice: 'encrypted-storage',
    keychainEnabled: false, keychainAvailable: true, linkedCount: 0
  });
  assert.equal(await service.isKeychainEnabled(), false);
  await auth.runCursorSync({
    ...options, discover: true,
    async runSubcommand(args) {
      assert.deepEqual(args, ['sync', '--json', '--stored-only', '--billing-since', '2026-10-01']);
      return '{"synced":true}';
    }
  });
  assert.equal(loginChanges, 0);
  assert.equal(calls.length, 0);
  assert.equal(fs.existsSync(windowsFile), false);

  assert.deepEqual(await service.setKeychainEnabled(true), { ok: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(windowsFile, 'utf8')), expectedConsent());
  const restarted = createCursorKeychain(options);
  assert.equal(restarted.enabled(), true);
  assert.deepEqual(await auth.runCursorDiscover(options), { discovered: true, accountId });
  await restarted.refresh();
  assert.equal(calls.length, 1);

  options.token += '-rotated';
  assert.deepEqual(await auth.runCursorDiscover(options), { discovered: false, reason: 'encrypted-storage' });
  assert.equal(loginChanges, 1);
  assert.deepEqual(await service.refreshKeychain(), { ok: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(windowsFile, 'utf8')), expectedConsent());
  assert.equal(calls.length, 2);

  assert.deepEqual(await service.setKeychainEnabled(false), { ok: true });
  assert.equal(restarted.enabled(), false);
  assert.equal(fs.existsSync(windowsFile), false);
  assert.equal(fs.existsSync(macFile), true);
  assert.equal(auth.readActiveAccount(options).id, accountId);
  options.token += '-after-revocation';
  assert.equal((await service.status({ discover: true })).discoveryNotice, 'encrypted-storage');
  assert.equal(loginChanges, 1);
  assert.equal(calls.length, 2);
});

test('Linux cannot opt in even with an encrypted Cursor sign-in', async t => {
  const { options, calls, keychain } = await desktop(t, 'linux');
  assert.equal(keychain.available, false);
  assert.equal(keychain.enabled(), false);
  assert.equal(await keychain.refresh(true), false);
  assert.deepEqual(await auth.runCursorDiscover(options), { discovered: false, reason: 'encrypted-storage' });
  assert.deepEqual(calls, []);
});

test('Windows account removal cancels an import and consent cannot transfer to a recreated account', async t => {
  const { options, calls, keychain } = await desktop(t, 'win32');
  await keychain.refresh(true);
  options.token += '-rotated';
  const gate = Promise.withResolvers();
  options.prompt = () => gate.promise;
  const importing = keychain.refresh();
  assert.equal(keychain.enabled(), true);
  keychain.disable('user_TEST');
  assert.equal(calls.at(-1).aborted, true);
  gate.resolve();
  assert.equal(await importing, false);
  assert.equal(fs.existsSync(auth.consentPath(options)), false);

  options.prompt = null;
  await keychain.refresh(true);
  const file = auth.credentialsPath(options.home);
  const credentials = JSON.parse(fs.readFileSync(file, 'utf8'));
  credentials.accounts.user_TEST.createdAt = '2026-01-01T00:00:00.000Z';
  fs.writeFileSync(file, JSON.stringify(credentials));
  options.token += '-recreated-account';
  assert.equal(keychain.enabled(), false);
  assert.equal(await keychain.refresh(), false);
  assert.equal(calls.length, 3);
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
