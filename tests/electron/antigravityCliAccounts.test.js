'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { CredentialStore, writePrivateJsonAtomic } = require('../../src/shared/credentialStore');
const { createAntigravityCliAccountService } = require('../../src/electron/providers/antigravity/cliAccountService');
const { createCliCredentialStore, parseCliCredential, credentialError } = require('../../src/electron/providers/antigravity/cliCredentials');

function login(email, accessToken = 'fixture-access') {
  return {
    auth_method: 'consumer', id_token_email: email,
    token: { access_token: accessToken, refresh_token: `fixture-refresh-${email}` }
  };
}

function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-agy-accounts-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const tokenFile = path.join(root, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  const credentialStore = new CredentialStore(path.join(root, 'widget'));
  const loginStore = createCliCredentialStore({ home: root, env: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true' }, ...options });
  let refreshes = 0;
  const storage = {
    isAsyncEncryptionAvailable: async () => true, getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptStringAsync: async value => Buffer.from(value).reverse(),
    decryptStringAsync: async bytes => ({ result: bytes.reverse().toString() })
  };
  const restart = () => createAntigravityCliAccountService({ storage, platform: options.storagePlatform ?? 'darwin',
    readEmail: options.readEmail, getCredentialStore: () => credentialStore, loginStore,
    login: options.login || (async () => {
      const credential = parseCliCredential((await loginStore.read()).contents);
      if (!credential) throw credentialError('cliNoLogin');
      return credential;
    }),
    onSwitched: () => { refreshes++; options.onSwitched?.(); } });
  return { tokenFile, credentialStore, storage, service: restart(), restart, refreshes: () => refreshes };
}

test('saves CLI accounts, restores a selected login, and preserves the departing login', async (t) => {
  const { service, tokenFile, credentialStore, refreshes } = fixture(t);
  const first = login('alice@example.test');
  const second = login('bob@example.test');
  credentialStore.writeAntigravityCredential('linked-google', { refreshToken: 'fixture-linked' });

  writePrivateJsonAtomic(tokenFile, first);
  const savedFirst = await service.addAccount();
  assert.equal(savedFirst.ok, true);
  assert.equal(savedFirst.accounts[0].accountEmail, first.id_token_email);
  assert.equal(savedFirst.activeId, savedFirst.accounts[0].id);
  assert.doesNotMatch(fs.readFileSync(credentialStore.filePath, 'utf8'), /fixture-access|fixture-refresh/);
  assert.doesNotMatch(JSON.stringify(savedFirst), /fixture-access|fixture-refresh/);

  writePrivateJsonAtomic(tokenFile, second);
  const savedSecond = await service.addAccount();
  assert.equal(savedSecond.accounts.length, 2);
  assert.equal(savedSecond.activeId, savedSecond.accounts[1].id);
  const renewedSecond = login(second.id_token_email, 'fixture-renewed');
  writePrivateJsonAtomic(tokenFile, renewedSecond);

  const switched = await service.switchTo(savedFirst.activeId);
  assert.equal(switched.activeId, savedFirst.activeId);
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile, 'utf8')), first);
  assert.equal(refreshes(), 1);
  assert.equal((await service.switchTo(savedSecond.activeId)).activeId, savedSecond.activeId);
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile, 'utf8')), renewedSecond);
  assert.equal(refreshes(), 2);
  assert.deepEqual(credentialStore.readAntigravityCredential('linked-google'), { refreshToken: 'fixture-linked' });

  const removed = await service.remove(savedSecond.activeId);
  assert.equal(removed.removedAccountKey, null);
  assert.deepEqual(removed.accounts.map(row => row.accountEmail), [first.id_token_email]);
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile, 'utf8')), renewedSecond);
});

test('switch refreshes quota if the login was installed before directory sync failed', { skip: process.platform === 'win32' }, async t => {
  const { service, tokenFile, refreshes } = fixture(t);
  const target = login('b@example.test');
  writePrivateJsonAtomic(tokenFile, target);
  const saved = await service.addAccount();
  writePrivateJsonAtomic(tokenFile, login('a@example.test'));
  assert.ok((await service.addAccount()).ok);

  const sync = fs.fsyncSync;
  t.mock.method(fs, 'fsyncSync', fd => {
    if (fs.fstatSync(fd).isDirectory()) throw new Error('directory sync failed');
    sync(fd);
  });
  assert.deepEqual(await service.switchTo(saved.activeId), { ok: false, errorCode: 'cliStoreUnavailable' });
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile)), target);
  assert.equal(refreshes(), 1);
});

test('refuses to overwrite a changed keyring login and confirms where the next launch will read', async (t) => {
  const initial = JSON.stringify(login('alice@example.test'));
  const next = JSON.stringify(login('bob@example.test'));
  const concurrent = JSON.stringify(login('charlie@example.test'));
  let contents = initial;
  let reads = 0;
  let changeAt = -1;
  const writes = [];
  const keyring = {
    read: () => ++reads === changeAt ? (contents = concurrent) : contents,
    write: (value) => { writes.push(value); contents = value; }
  };
  const { service, tokenFile } = fixture(t, { env: {}, platform: 'darwin', keyring });
  const first = await service.addAccount();
  contents = next;
  const second = await service.addAccount();
  assert.equal(second.ok, true);
  writePrivateJsonAtomic(tokenFile, login('file@example.test'));
  changeAt = reads + 2;
  assert.deepEqual(await service.switchTo(first.activeId), { ok: false, errorCode: 'cliLoginChanged' });
  assert.deepEqual(writes, []);
  assert.equal(contents, concurrent);

  assert.equal((await service.switchTo(first.activeId)).activeId, first.activeId);
  assert.deepEqual(writes, [initial]);
  assert.equal(JSON.parse(fs.readFileSync(tokenFile, 'utf8')).id_token_email, 'file@example.test');
});

test('allows restoring a saved sign-in after logout and preserves an unsupported sign-in', async (t) => {
  const { service, tokenFile } = fixture(t);
  assert.deepEqual(await service.addAccount(), { ok: false, errorCode: 'cliNoLogin' });
  const first = login('alice@example.test');
  writePrivateJsonAtomic(tokenFile, first);
  const saved = await service.addAccount();
  const business = { ...login('business@example.test'), auth_method: 'enterprise' };
  writePrivateJsonAtomic(tokenFile, business);
  assert.deepEqual(await service.switchTo(saved.activeId), { ok: false, errorCode: 'cliNoLogin' });
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile, 'utf8')), business);

  fs.unlinkSync(tokenFile);
  assert.equal((await service.switchTo(saved.activeId)).activeId, saved.activeId);
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile, 'utf8')), first);
  if (process.platform !== 'win32') assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);
});

test('does not switch the keyring while agy is temporarily using its fallback', async (t) => {
  const native = JSON.stringify(login('alice@example.test'));
  const keyring = { read: () => native, write: () => assert.fail('unexpected write') };
  const { service, tokenFile } = fixture(t, { env: {}, platform: 'darwin', keyring });
  const marker = path.join(path.dirname(tokenFile), 'cache', 'antigravity-keyring-unavailable');
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, 'fixture');
  assert.deepEqual(await service.addAccount(), { ok: false, errorCode: 'cliStoreUnavailable' });
  const expired = new Date(Date.now() - 61 * 60 * 1000);
  fs.utimesSync(marker, expired, expired);
  assert.equal((await service.addAccount()).ok, true);
});

test('detects an unsaved login without opening the keyring or persisting the account', async t => {
  let email = 'first@example.test';
  const { service, credentialStore } = fixture(t, {
    readEmail: async () => email,
    env: {}, platform: 'darwin', keyring: { read: () => assert.fail('unexpected keyring access') }
  });
  const first = await service.state();
  assert.equal(first.activeEmail, email);
  assert.deepEqual(first.accounts, []);
  email = 'second@example.test';
  const second = await service.state();
  assert.equal(second.activeEmail, email);
  assert.notEqual(second.activeId, first.activeId);
  email = null;
  assert.equal((await service.state()).activeId, null);
  assert.equal(fs.existsSync(credentialStore.filePath), false);
});

test('an unavailable encryption backend never replaces the CLI login or stores a plaintext fallback', async t => {
  const { service, tokenFile, storage, credentialStore } = fixture(t, { readEmail: async () => 'bob@example.test' });
  const first = login('alice@example.test');
  writePrivateJsonAtomic(tokenFile, first);
  storage.isAsyncEncryptionAvailable = async () => false;
  assert.deepEqual(await service.addAccount(), { ok: false, errorCode: 'credentialStorageUnavailable' });
  assert.equal(fs.existsSync(credentialStore.filePath), false);
  storage.isAsyncEncryptionAvailable = async () => true;
  const saved = await service.addAccount();
  const second = login('bob@example.test');
  writePrivateJsonAtomic(tokenFile, second);
  storage.isAsyncEncryptionAvailable = async () => false;
  assert.deepEqual(await service.state(), { ok: false, errorCode: 'credentialStorageUnavailable' });
  assert.deepEqual(await service.switchTo(saved.activeId), { ok: false, errorCode: 'credentialStorageUnavailable' });
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile, 'utf8')), second);
});

test('Linux checks the actual async encryption provider before saving a CLI sign-in', async t => {
  for (const tag of ['v10', 'unknown', 'v11', 'v12']) {
    const { service, tokenFile, storage, credentialStore } = fixture(t, { storagePlatform: 'linux' });
    writePrivateJsonAtomic(tokenFile, login('a@example.test'));
    storage.encryptStringAsync = async () => Buffer.from(tag + '-fixture');
    const result = await service.addAccount();
    const supported = tag === 'v11' || tag === 'v12';
    assert.equal(result.ok, supported, tag);
    if (!supported) assert.equal(result.errorCode, 'credentialStorageUnavailable');
    assert.equal(fs.existsSync(credentialStore.filePath), supported);
  }
});

test('the switcher keeps an externally signed-in account when leaving it and verifies the next login', async t => {
  const { service, tokenFile } = fixture(t);
  writePrivateJsonAtomic(tokenFile, login('alice@example.test'));
  const saved = await service.addAccount();
  writePrivateJsonAtomic(tokenFile, login('bob@example.test'));
  const external = await service.state();
  assert.equal(external.activeEmail, 'bob@example.test');
  assert.equal(external.accounts.length, 1);
  const result = await service.switchTo(saved.activeId);
  assert.equal(result.accounts.length, 2);
  assert.equal(result.activeEmail, 'alice@example.test');
  assert.equal((await service.switchTo(external.activeId)).activeEmail, 'bob@example.test');
});

test('browser login isolates the agy home, saves the new account and leaves the live account untouched', async t => {
  const { EventEmitter } = require('node:events');
  const { loginWithAgy } = require('../../src/electron/providers/antigravity/cliLogin');
  const { accountKey } = require('../../src/shared/providers/antigravity/oauth');
  let temporaryHome;
  const { prepareCliHomes } = require('../../src/electron/providers/antigravity/cliLogin');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-agy-login-test-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const prefix = prepareCliHomes('login-test', tmp);
  const { service, tokenFile, credentialStore, refreshes } = fixture(t, {
    login: signal => loginWithAgy(signal, {
      cliHomePrefix: prefix,
      env: { PATH: path.dirname(tokenFile), GEMINI_HOME: 'live', AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'false' },
      spawnCli(command, args, { cwd, env }) {
        assert.equal(path.dirname(command), path.dirname(tokenFile));
        assert.deepEqual(args, ['login']);
        assert.equal(cwd, env.HOME);
        assert.equal(cwd, env.USERPROFILE);
        assert.equal(env.GEMINI_HOME, undefined);
        assert.equal(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, 'true');
        temporaryHome = cwd;
        const file = path.join(cwd, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
        writePrivateJsonAtomic(file, login('legacy@example.test'));
        writePrivateJsonAtomic(file + '-unified', login('bob@example.test'));
        fs.writeFileSync(file + '-unified-session', '');
        const child = new EventEmitter();
        queueMicrotask(() => child.emit('close', 0));
        return child;
      }
    })
  });
  const a = login('alice@example.test');
  writePrivateJsonAtomic(tokenFile, a);
  fs.writeFileSync(path.join(path.dirname(tokenFile), process.platform === 'win32' ? 'agy.exe' : 'agy'), '');
  const result = await service.addAccount();
  assert.equal(result.ok, true);
  assert.ok(temporaryHome.startsWith(prefix));
  assert.equal(fs.existsSync(temporaryHome), false);
  assert.equal(result.activeAccountKey, accountKey(a.id_token_email));
  assert.deepEqual(result.accounts.map(row => row.accountEmail), ['bob@example.test']);
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile, 'utf8')), a);
  assert.doesNotMatch(JSON.stringify(result) + fs.readFileSync(credentialStore.filePath, 'utf8'), /fixture-access|fixture-refresh/);
  assert.equal(refreshes(), 0);
  const switched = await service.switchTo(result.accounts[0].id);
  assert.equal(switched.activeEmail, 'bob@example.test');
  assert.equal(switched.accounts.length, 2);
  assert.equal((await service.switchTo(result.activeId)).activeEmail, a.id_token_email);
});

test('signing in again renews the active login so leaving it cannot restore the old one', async t => {
  let next;
  const { service, tokenFile } = fixture(t, { login: async () => parseCliCredential(JSON.stringify(next)) });
  writePrivateJsonAtomic(tokenFile, login('alice@example.test', 'old'));
  next = login('alice@example.test', 'new');
  const alice = await service.addAccount();
  assert.equal(alice.activeId, alice.accounts[0].id);
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile, 'utf8')), next);
  const renewed = next;
  next = login('bob@example.test');
  const bob = await service.addAccount();
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile, 'utf8')), renewed);
  assert.equal((await service.switchTo(bob.accounts[1].id)).ok, true);
  assert.equal((await service.switchTo(alice.activeId)).ok, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile, 'utf8')), renewed);
});

for (const change of ['a different collection', 'stale tokens']) {
  test(`re-login rejects ${change} even when the email still matches`, async t => {
    const email = 'alice@example.test';
    const original = JSON.stringify(login(email, 'old'));
    let selected = { collection: '/original', contents: original };
    const { service, credentialStore, refreshes } = fixture(t, {
      env: {}, platform: 'darwin',
      keyring: {
        read: () => selected,
        write(contents) {
          if (change === 'a different collection') selected = { collection: '/other', contents };
        }
      },
      login: async () => parseCliCredential(JSON.stringify(login(email, 'new')))
    });
    assert.deepEqual(await service.addAccount(), { ok: false, errorCode: 'cliLoginChanged' });
    assert.equal(fs.existsSync(credentialStore.filePath), false);
    assert.equal(refreshes(), 1);
  });
}

test('a failed saved copy reports the renewed live login without inventing a saved row', async t => {
  const renewed = login('a@example.test', 'renewed');
  const { service, tokenFile, credentialStore } = fixture(t, {
    login: async () => parseCliCredential(JSON.stringify(renewed))
  });
  writePrivateJsonAtomic(tokenFile, login('a@example.test', 'old'));
  t.mock.method(credentialStore, 'writeDocument', () => { throw new Error('read only'); });
  let refreshes = 0;
  const { invoke } = cliIpc(service, { refreshLimits: async () => { refreshes++; } });
  const result = await invoke('addCliAccount');
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile)), renewed);
  assert.deepEqual(result, { ...await service.state(), ok: false, errorCode: 'cliRenewalNotSaved' });
  assert.deepEqual(result.accounts, []);
  assert.equal(refreshes, 1);
});

test('does not save a sign-in while the active login cannot be read', async t => {
  const keyring = { read: () => { throw credentialError('cliStoreUnavailable'); }, write: () => assert.fail('unexpected write') };
  const { service, credentialStore } = fixture(t, {
    env: {}, platform: 'darwin', keyring,
    login: async () => parseCliCredential(JSON.stringify(login('alice@example.test', 'new')))
  });
  assert.deepEqual(await service.addAccount(), { ok: false, errorCode: 'cliStoreUnavailable' });
  assert.equal(fs.existsSync(credentialStore.filePath), false);
});

test('cancelling while the active login is being read reports cancelled even if the read fails', async t => {
  let service;
  const keyring = {
    read: () => { service.cancelLogin(); throw credentialError('cliStoreUnavailable'); },
    write: () => assert.fail('unexpected write')
  };
  const setup = fixture(t, {
    env: {}, platform: 'darwin', keyring,
    login: async () => parseCliCredential(JSON.stringify(login('alice@example.test')))
  });
  service = setup.service;
  assert.deepEqual(await service.addAccount(), { ok: false, errorCode: 'cancelled' });
  assert.equal(fs.existsSync(setup.credentialStore.filePath), false);
});

test('cancelling an isolated login rejects a duplicate and discards even a late success', async t => {
  const started = Promise.withResolvers();
  const { service, credentialStore } = fixture(t, {
    login: signal => new Promise(resolve => {
      started.resolve(() => {
        assert.equal(signal.aborted, true);
        resolve(parseCliCredential(JSON.stringify(login('alice@example.test'))));
      });
    })
  });
  const pending = service.addAccount();
  const finish = await started.promise;
  assert.deepEqual(await service.addAccount(), { ok: false, errorCode: 'loginInProgress' });
  service.cancelLogin();
  finish();
  assert.deepEqual(await pending, { ok: false, errorCode: 'cancelled' });
  assert.equal(fs.existsSync(credentialStore.filePath), false);
});

test('a changed agy session marker invalidates replacement even with identical contents', async t => {
  const { tokenFile } = fixture(t);
  const store = createCliCredentialStore({ home: path.resolve(tokenFile, '../../..'), env: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true' } });
  const a = login('alice@example.test');
  writePrivateJsonAtomic(tokenFile, a);
  writePrivateJsonAtomic(tokenFile + '-unified', a);
  const old = await store.read();
  fs.writeFileSync(tokenFile + '-unified-session', '');
  const b = JSON.stringify(login('bob@example.test'));
  await assert.rejects(store.replace(old, b), { code: 'cliLoginChanged' });
  await store.replace(await store.read(), b);
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile, 'utf8')), a);
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile + '-unified', 'utf8')), JSON.parse(b));
});

test('agy cancellation, timeout and unsuccessful exit clean the temporary login home', async t => {
  const { EventEmitter } = require('node:events');
  const { loginWithAgy } = require('../../src/electron/providers/antigravity/cliLogin');
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-agy-command-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  fs.writeFileSync(path.join(bin, process.platform === 'win32' ? 'agy.exe' : 'agy'), '');
  for (const code of ['cancelled', 'TIMEOUT', 'loginFailed']) {
    const controller = new AbortController();
    let home;
    const result = loginWithAgy(controller.signal, {
      env: { PATH: bin }, timeoutMs: 100,
      spawnCli(_command, _args, { cwd }) {
        home = cwd;
        const child = new EventEmitter();
        child.kill = () => queueMicrotask(() => child.emit('close', null));
        if (code === 'cancelled') queueMicrotask(() => controller.abort());
        if (code === 'loginFailed') queueMicrotask(() => child.emit('close', 1));
        return child;
      }
    });
    await assert.rejects(result, { code });
    assert.ok(home);
    assert.equal(fs.existsSync(home), false);
  }
});

test('agy cancellation removes the temporary home before the child closes', async t => {
  const { EventEmitter } = require('node:events');
  const { loginWithAgy } = require('../../src/electron/providers/antigravity/cliLogin');
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-agy-immediate-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  fs.writeFileSync(path.join(bin, process.platform === 'win32' ? 'agy.exe' : 'agy'), '');
  const controller = new AbortController();
  let home;
  let close;
  let started;
  const startedPromise = new Promise(resolve => { started = resolve; });
  const pending = loginWithAgy(controller.signal, {
    env: { PATH: bin },
    spawnCli(_command, _args, { cwd }) {
      home = cwd;
      const child = new EventEmitter();
      child.kill = () => {};
      close = () => child.emit('close', null);
      started();
      return child;
    }
  });
  await startedPromise;
  controller.abort();
  assert.equal(fs.existsSync(home), false);
  close();
  await assert.rejects(pending, { code: 'cancelled' });
});

function quotaFixture(t, onUsage = () => {}, options = {}) {
  const { service, tokenFile, restart, storage, credentialStore, refreshes } = fixture(t, options);
  const home = path.resolve(tokenFile, '../../..');
  fs.writeFileSync(path.join(home, process.platform === 'win32' ? 'agy.exe' : 'agy'), '');
  const homes = new Set();
  const deps = {
    env: { PATH: home, HOME: home, GEMINI_HOME: 'must-not-leak' },
    execFile(_command, args, { env }, callback) {
      queueMicrotask(() => {
        if (args[0] === '--version') return callback(null, '1.6.1');
        if (args[0] === 'help') return callback(null, '  --status  Check login');
        const file = path.join(env.HOME, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
        if (!fs.statSync(file).isFile()) return callback(new Error('live store unavailable'));
        const email = JSON.parse(fs.readFileSync(file)).id_token_email;
        if (!email) return callback(new Error('unsupported login'));
        if (env.HOME !== home) {
          homes.add(env.HOME);
          assert.equal(env.HOME, env.USERPROFILE);
          assert.equal(env.GEMINI_HOME, undefined);
          assert.equal(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, 'true');
        }
        if (args[0] === 'login') return callback(null, `Signed in as ${email} (Google OAuth).`);
        assert.deepEqual(args, ['usage', '--json']);
        const answer = () => callback(null, JSON.stringify({
          status: 'SUCCESS', num_turns: 0, command: { data: { groups: [{
            name: 'Gemini Models', buckets: [{ window: 'weekly', remaining_fraction: email.startsWith('a') ? 0.3 : 0.8 }]
          }] } }
        }));
        if (!onUsage(email, file, answer)) answer();
      });
      return { kill() {} };
    }
  };
  const add = async email => {
    writePrivateJsonAtomic(tokenFile, login(email));
    return (await service.addAccount()).activeId;
  };
  return { service, tokenFile, homes, deps, add, restart, storage, credentialStore, refreshes };
}

test('CLI only reads the live account once, isolates saved profiles and retains renewed logins', async t => {
  const { service, tokenFile, homes, deps, add } = quotaFixture(t, (email, file) => {
    if (email.startsWith('b')) writePrivateJsonAtomic(file, login(email, 'renewed'));
  });
  const b = await add('b@example.test');
  await add('a@example.test');
  const original = fs.readFileSync(tokenFile);
  const rows = await service.readQuota(deps, true);
  assert.deepEqual(rows.map(row => [row.accountEmail, row.windows[0].remainingFraction]),
    [['a@example.test', 0.3], ['b@example.test', 0.8]]);
  assert.equal(homes.size, 1);
  assert.ok([...homes].every(home => !fs.existsSync(home)));
  assert.deepEqual(fs.readFileSync(tokenFile), original);
  assert.equal((await service.readQuota(deps, false)).accountEmail, 'a@example.test');
  assert.equal(homes.size, 1);
  assert.equal((await service.switchTo(b)).ok, true);
  assert.equal(JSON.parse(fs.readFileSync(tokenFile)).token.access_token, 'renewed');
});

for (const mode of ['cli', 'auto']) {
  test(`${mode} preserves a live CLI grant rotation across an external account change`, async t => {
    const renewed = login('a@example.test', 'renewed');
    renewed.token.refresh_token = 'rotated-grant';
    const { service, restart, deps, tokenFile, add } = quotaFixture(t, (_, file) => {
      writePrivateJsonAtomic(file, renewed);
    });
    const a = await add(renewed.id_token_email);
    await service.readQuota(deps, mode === 'cli');
    writePrivateJsonAtomic(tokenFile, login('b@example.test'));
    assert.ok((await restart().switchTo(a)).ok);
    assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile)), renewed);
  });
}

test('a live renewal cannot recreate a removed saved login', async t => {
  const started = Promise.withResolvers();
  const { service, deps, add } = quotaFixture(t, (email, file, answer) => {
    writePrivateJsonAtomic(file, login(email, 'late'));
    started.resolve(answer);
    return true;
  });
  const a = await add('a@example.test');
  const pending = service.readQuota(deps, true);
  const finish = await started.promise;
  assert.ok((await service.remove(a)).ok);
  finish();
  await pending;
  assert.deepEqual((await service.state()).accounts, []);
});

test('an external change of live identity during usage cannot replace the saved account', async t => {
  const { service, deps, tokenFile, add } = quotaFixture(t, (_, file) => {
    writePrivateJsonAtomic(file, login('b@example.test'));
  });
  const a = await add('a@example.test');
  await service.readQuota(deps, true);
  fs.unlinkSync(tokenFile);
  assert.deepEqual((await service.state()).accounts.map(row => row.id), [a]);
  assert.ok((await service.switchTo(a)).ok);
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile)), login('a@example.test'));
});

test('a failed live credential backup preserves usable quota and the native renewal', async t => {
  const { service, deps, credentialStore, tokenFile, add } = quotaFixture(t, (email, file) => {
    writePrivateJsonAtomic(file, login(email, 'renewed'));
  });
  await add('a@example.test');
  const write = t.mock.method(credentialStore, 'writeDocument', () => { throw new Error('read only'); });
  const [row] = await service.readQuota(deps, true);
  assert.equal(write.mock.callCount(), 1);
  assert.equal(row.windows[0].remainingFraction, 0.3);
  assert.equal(JSON.parse(fs.readFileSync(tokenFile)).token.access_token, 'renewed');
});

test('a failed live usage command still preserves a saved login renewed by status', async t => {
  const { service, restart, deps, tokenFile, add } = quotaFixture(t);
  const a = await add('a@example.test');
  const renewed = login('a@example.test', 'status-renewal');
  renewed.token.refresh_token = 'rotated-grant';
  const execFile = deps.execFile;
  deps.execFile = (command, args, options, callback) => {
    if (args[0] === 'login') writePrivateJsonAtomic(tokenFile, renewed);
    if (args[0] === 'usage') {
      queueMicrotask(() => callback(new Error('offline')));
      return { kill() {} };
    }
    return execFile(command, args, options, callback);
  };
  const rows = await service.readQuota(deps, true);
  assert.deepEqual(rows[0].windows, []);
  fs.unlinkSync(tokenFile);
  assert.ok((await restart().switchTo(a)).ok);
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile)), renewed);
});

for (const failure of ['decryption', 'encryption', 'write']) {
  test(`an isolated renewal survives a temporary ${failure} failure without repeating usage`, async t => {
    const renewed = login('b@example.test', 'renewed');
    renewed.token.refresh_token = 'rotated-grant';
    let probes = 0;
    const { service, restart, deps, add, tokenFile, homes, storage, credentialStore } = quotaFixture(t, (email, file) => {
      if (email !== renewed.id_token_email) return;
      probes++;
      writePrivateJsonAtomic(file, renewed);
      if (failure === 'decryption') {
        // Fail the saved-copy check after the isolated command rotated B.
        t.mock.method(storage, 'decryptStringAsync', async () => { throw new Error('locked'); }, { times: 1 });
      }
    });
    const b = await add(renewed.id_token_email);
    writePrivateJsonAtomic(tokenFile, login('a@example.test'));
    if (failure === 'encryption') {
      t.mock.method(storage, 'encryptStringAsync', async () => { throw new Error('locked'); }, { times: 1 });
    } else if (failure === 'write') {
      t.mock.method(credentialStore, 'writeDocument', () => { throw new Error('busy'); }, { times: 1 });
    }
    const rows = await service.readQuota(deps, true);
    assert.equal(probes, 1);
    assert.ok([...homes].every(home => !fs.existsSync(home)));
    assert.ok((await restart().switchTo(b)).ok);
    assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile)), renewed);
    assert.ok(rows[1].windows.length);
  });
}

for (const action of ['removal', 'replacement']) {
  test(`a locked original does not trigger a renewal retry after ${action}`, async t => {
    const started = Promise.withResolvers();
    const { service, tokenFile, deps, storage, credentialStore, add } = quotaFixture(t, (email, file, answer) => {
      if (!email.startsWith('b')) return;
      writePrivateJsonAtomic(file, login(email, 'late'));
      started.resolve(answer);
      return true;
    });
    const b = await add('b@example.test');
    const live = login('a@example.test');
    writePrivateJsonAtomic(tokenFile, live);
    const pending = service.readQuota(deps, true);
    const finish = await started.promise;
    const [original] = credentialStore.readDocument().credentials.providers.antigravity.cliAccounts;
    const decrypt = storage.decryptStringAsync;
    let lockedReads = 0;
    storage.decryptStringAsync = async bytes => {
      if (bytes.toString('base64') !== original) return decrypt(bytes);
      lockedReads++;
      throw new Error('locked');
    };
    if (action === 'removal') {
      assert.ok((await service.remove(b)).ok);
    } else {
      writePrivateJsonAtomic(tokenFile, login('b@example.test', 'new-login'));
      assert.ok((await service.addAccount()).ok);
      writePrivateJsonAtomic(tokenFile, live);
    }
    lockedReads = 0;
    finish();
    await pending;
    assert.equal(lockedReads, 1);
    storage.decryptStringAsync = decrypt;
    const result = await service.switchTo(b);
    if (action === 'removal') assert.equal(result.errorCode, 'cliAccountMissing');
    else assert.equal(JSON.parse(fs.readFileSync(tokenFile)).token.access_token, 'new-login');
  });
}

test('persistent storage failure stops after one retry and leaves no isolated login behind', async t => {
  const { service, deps, add, homes, credentialStore } = quotaFixture(t, (email, file) => {
    if (email.startsWith('b')) writePrivateJsonAtomic(file, login(email, 'renewed'));
  });
  await add('b@example.test');
  await add('a@example.test');
  const before = credentialStore.readDocument();
  const write = t.mock.method(credentialStore, 'writeDocument', () => { throw new Error('read only'); });
  const [live, saved] = await service.readQuota(deps, true);
  assert.equal(write.mock.callCount(), 2);
  assert.deepEqual(credentialStore.readDocument(), before);
  assert.ok(live.windows.length);
  assert.deepEqual(saved, { accountEmail: 'b@example.test', windows: [] });
  assert.ok([...homes].every(home => !fs.existsSync(home)));
});

test('a failed isolated usage command still saves the grant rotated by login status', async t => {
  const { service, restart, deps, add, tokenFile, homes } = quotaFixture(t);
  const b = await add('b@example.test');
  await add('a@example.test');
  const rotated = login('b@example.test', 'new-access');
  rotated.token.refresh_token = 'new-grant';
  const execFile = deps.execFile;
  deps.execFile = (command, args, options, callback) => {
    const home = options.env.HOME;
    if (home !== deps.env.HOME) {
      if (args[0] === 'login') writePrivateJsonAtomic(path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), rotated);
      if (args[0] === 'usage') {
        queueMicrotask(() => callback(new Error('quota unavailable')));
        return { kill() {} };
      }
    }
    return execFile(command, args, options, callback);
  };
  const rows = await service.readQuota(deps, true);
  assert.deepEqual(rows[1], { accountEmail: 'b@example.test', windows: [] });
  assert.equal(homes.size, 1);
  assert.ok([...homes].every(home => !fs.existsSync(home)));
  assert.ok((await restart().switchTo(b)).ok);
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile)), rotated);
});

test('a changed identity discards the isolated reading and never replaces the saved login', async t => {
  const { service, tokenFile, deps, add } = quotaFixture(t, (email, file) => {
    if (email.startsWith('b')) writePrivateJsonAtomic(file, login('a@example.test'));
  });
  const b = await add('b@example.test');
  await add('a@example.test');
  const rows = await service.readQuota(deps, true);
  assert.ok(rows[0].windows.length);
  assert.deepEqual(rows[1], { accountEmail: 'b@example.test', windows: [] });
  await service.switchTo(b);
  assert.equal(JSON.parse(fs.readFileSync(tokenFile)).id_token_email, 'b@example.test');
});

test('cancelling quota retires the temporary home but keeps a completed isolated renewal', async t => {
  const controller = new AbortController();
  const started = Promise.withResolvers();
  const rotated = login('b@example.test', 'renewed');
  rotated.token.refresh_token = 'rotated-grant';
  const { service, restart, tokenFile, deps, add, homes } = quotaFixture(t, (email, file, answer) => {
    if (email !== rotated.id_token_email) return false;
    writePrivateJsonAtomic(file, rotated);
    started.resolve(answer);
    return true;
  });
  const b = await add(rotated.id_token_email);
  writePrivateJsonAtomic(tokenFile, login('a@example.test'));
  const pending = service.readQuota({ ...deps, signal: controller.signal }, true);
  const finish = await started.promise;
  controller.abort();
  assert.ok([...homes].every(home => !fs.existsSync(home)));
  finish();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.ok((await restart().switchTo(b)).ok);
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile)), rotated);
});

test('a late CLI token renewal cannot recreate a removed account', async t => {
  const started = Promise.withResolvers();
  const { service, deps, add } = quotaFixture(t, (email, file, answer) => {
    if (!email.startsWith('b')) return false;
    writePrivateJsonAtomic(file, login(email, 'late'));
    started.resolve(answer);
    return true;
  });
  const b = await add('b@example.test');
  await add('a@example.test');
  const pending = service.readQuota(deps, true);
  const finish = await started.promise;
  await service.remove(b);
  finish();
  await pending;
  assert.deepEqual((await service.state()).accounts.map(a => a.accountEmail), ['a@example.test']);
});

test('Limits marks only the local CLI identity and switches only saved targets in grouped rows', () => {
  const cli = { activeAccountKey: 'a', accounts: [{ id: 'local-b', accountKey: 'b' }] };
  const owner = require('../../src/electron/renderer/providers/antigravity/windows')({ antigravityAccounts: { state: () => cli } });
  const options = key => owner.accountControlOptions({ accountKey: key }, { accountRow: true });
  assert.equal(options('a').active, true);
  assert.equal(options('b').switchAccount.id, 'local-b');
  assert.equal(options('remote').switchAccount, undefined);
  assert.equal(owner.accountControlOptions({ accountKey: 'a' }, {}), null);
});

test('re-signing in updates both copies after an older live quota command finishes renewing', async t => {
  const email = 'a@example.test';
  const started = Promise.withResolvers();
  const { service, tokenFile, deps } = quotaFixture(t, (_, file, answer) => {
    started.resolve(() => {
      writePrivateJsonAtomic(file, login(email, 'quota-renewal'));
      answer();
    });
    return true;
  }, { login: async () => parseCliCredential(JSON.stringify(login(email, 'browser'))) });
  writePrivateJsonAtomic(tokenFile, login(email, 'old'));
  const quota = service.readQuota(deps, true);
  const finish = await started.promise;
  const adding = service.addAccount();
  await new Promise(resolve => setImmediate(resolve));
  finish();
  await quota;
  const result = await adding;
  assert.ok(result.ok);
  assert.equal(JSON.parse(fs.readFileSync(tokenFile)).token.access_token, 'browser');
  fs.unlinkSync(tokenFile);
  assert.ok((await service.switchTo(result.activeId)).ok);
  assert.equal(JSON.parse(fs.readFileSync(tokenFile)).token.access_token, 'browser');
});

test('cancelling a re-login releases the account lane while live quota continues', async t => {
  const email = 'a@example.test';
  const started = Promise.withResolvers();
  const { service, tokenFile, deps } = quotaFixture(t, (_, file, answer) => {
    started.resolve(answer);
    return true;
  }, { login: async () => parseCliCredential(JSON.stringify(login(email, 'browser'))) });
  const original = login(email);
  writePrivateJsonAtomic(tokenFile, original);
  const quota = service.readQuota(deps);
  const finish = await started.promise;
  const adding = service.addAccount();
  await new Promise(resolve => setImmediate(resolve));
  service.cancelLogin();
  const result = await Promise.race([adding, new Promise(resolve => setImmediate(resolve))]);
  finish();
  assert.equal((await quota).accountEmail, email);
  assert.deepEqual(result, { ok: false, errorCode: 'cancelled' });
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile)), original);
  assert.deepEqual((await service.state()).accounts, []);
});

test('cancelling an add queued behind a renewal settles before storage resumes', async t => {
  const { service, storage, tokenFile, deps, add } = quotaFixture(t, (email, file) => {
    if (email.startsWith('b')) writePrivateJsonAtomic(file, login(email, 'renewed'));
  });
  const b = await add('b@example.test');
  writePrivateJsonAtomic(tokenFile, login('a@example.test'));
  const blocked = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const encrypt = storage.encryptStringAsync;
  storage.encryptStringAsync = async value => {
    if (value.includes('renewed')) {
      blocked.resolve();
      await resume.promise;
    }
    return encrypt(value);
  };
  const quota = service.readQuota(deps, true);
  await blocked.promise;
  const adding = service.addAccount();
  await new Promise(resolve => setImmediate(resolve));
  service.cancelLogin();
  const result = await Promise.race([adding, new Promise(resolve => setImmediate(resolve))]);
  resume.resolve();
  await Promise.all([quota, adding]);
  assert.deepEqual(result, { ok: false, errorCode: 'cancelled' });
  assert.deepEqual((await service.state()).accounts.map(row => row.id), [b]);
  assert.ok((await service.switchTo(b)).ok);
  assert.equal(JSON.parse(fs.readFileSync(tokenFile)).token.access_token, 'renewed');
});

test('cancelling after active login replacement starts still commits the saved copy', async t => {
  const email = 'a@example.test';
  let native = JSON.stringify(login(email, 'old'));
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const { service, restart, credentialStore, storage } = fixture(t, {
    env: {}, platform: 'darwin',
    keyring: {
      read: () => native,
      async write(value) { started.resolve(); await resume.promise; native = value; }
    },
    login: async () => parseCliCredential(JSON.stringify(login(email, 'renewed')))
  });
  const adding = service.addAccount();
  await started.promise;
  service.cancelLogin();
  resume.resolve();
  assert.ok((await adding).ok);
  assert.equal(JSON.parse(native).token.access_token, 'renewed');
  assert.equal((await restart().state()).accounts[0].accountEmail, email);
  const [saved] = credentialStore.readDocument().credentials.providers.antigravity.cliAccounts;
  const { result } = await storage.decryptStringAsync(Buffer.from(saved, 'base64'));
  assert.equal(JSON.parse(result).token.access_token, 'renewed');
});

test('a failed usage command waits for status to exit and re-sign-in respects an external switch', async t => {
  const email = 'a@example.test';
  const { service, tokenFile, deps } = quotaFixture(t, undefined, {
    login: async () => parseCliCredential(JSON.stringify(login(email, 'browser')))
  });
  writePrivateJsonAtomic(tokenFile, login(email, 'old'));
  const stopped = Promise.withResolvers();
  const execFile = deps.execFile;
  let failUsage;
  deps.execFile = (command, args, options, callback) => {
    if (args[0] === 'usage') {
      failUsage = () => callback(new Error('offline'));
      return { kill() {} };
    }
    if (args[0] === 'login') {
      queueMicrotask(failUsage);
      return { kill: () => stopped.resolve(() => callback(new Error('killed'))) };
    }
    return execFile(command, args, options, callback);
  };
  const failed = assert.rejects(service.readQuota(deps), /offline/);
  const close = await stopped.promise;
  const adding = service.addAccount();
  await new Promise(resolve => setImmediate(resolve));
  const external = login('b@example.test');
  writePrivateJsonAtomic(tokenFile, external);
  close();
  await failed;
  assert.deepEqual(await adding, { ok: false, errorCode: 'cliLoginChanged' });
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile)), external);
  assert.deepEqual((await service.state()).accounts, []);
});

test('a new login wins over an older CLI quota renewal still in flight', async t => {
  const started = Promise.withResolvers();
  const { service, tokenFile, deps, add } = quotaFixture(t, (email, file, answer) => {
    if (!email.startsWith('b')) return false;
    writePrivateJsonAtomic(file, login(email, 'late'));
    started.resolve(answer);
    return true;
  });
  const b = await add('b@example.test');
  await add('a@example.test');
  const pending = service.readQuota(deps, true);
  const finish = await started.promise;
  writePrivateJsonAtomic(tokenFile, login('b@example.test', 'new-login'));
  assert.equal((await service.addAccount()).ok, true);
  // An external change can still happen while the isolated check is running.
  writePrivateJsonAtomic(tokenFile, login('a@example.test'));
  finish();
  await pending;
  assert.ok((await service.switchTo(b)).ok);
  assert.equal(JSON.parse(fs.readFileSync(tokenFile)).token.access_token, 'new-login');
});

test('unknown identity defers saved CLI checks until the live store confirms logout', async t => {
  const { service, tokenFile, deps, add, homes } = quotaFixture(t);
  await add('b@example.test');
  writePrivateJsonAtomic(tokenFile, { auth_method: 'unsupported' });
  assert.deepEqual(await service.readQuota(deps, true), { partialReadings: [] });
  fs.unlinkSync(tokenFile);
  fs.mkdirSync(tokenFile);
  assert.deepEqual(await service.readQuota(deps, true), { partialReadings: [] });
  assert.equal(homes.size, 0);
  fs.rmdirSync(tokenFile);
  const [row] = await service.readQuota(deps, true);
  assert.equal(row.accountEmail, 'b@example.test');
  assert.equal(row.windows[0].remainingFraction, 0.8);
});

test('anonymous live usage stays on this device alongside verified saved accounts', async t => {
  const { fetchAntigravityLimits } = require('../../src/shared/limits/collector');
  const { cliDeviceKey } = require('../../src/shared/providers/antigravity/cliDeviceKey');
  const { service, deps, add } = quotaFixture(t);
  await add('b@example.test');
  await add('a@example.test');
  const execFile = deps.execFile;
  deps.execFile = (file, args, options, callback) => {
    if (options.env.HOME === deps.env.HOME && args[0] === 'login') {
      queueMicrotask(() => callback(new Error('status unavailable')));
      return { kill() {} };
    }
    return execFile(file, args, options, callback);
  };
  const rows = await fetchAntigravityLimits({ deviceId: 'desktop-A' }, {
    ...deps, antigravityCliQuota: service.readQuota
  });
  assert.equal(rows[0].accountKey, cliDeviceKey('desktop-A'));
  assert.ok(!rows[0].accountEmail);
  assert.equal(rows[0].windows[0].remainingPercent, 30);
  assert.equal(rows[1].accountEmail, 'b@example.test');
  assert.equal(rows[1].windows[0].remainingPercent, 80);
});

test('anonymous live fallback skips potentially duplicate saved probes until identity recovers', async t => {
  const { createLimitsRuntime } = require('../../src/shared/limits/runtime');
  const { service, deps, add, homes, tokenFile } = quotaFixture(t);
  await add('b@example.test');
  await add('a@example.test');
  const execFile = deps.execFile;
  let anonymous = false;
  deps.execFile = (file, args, options, callback) => {
    if (anonymous && options.env.HOME === deps.env.HOME && args[0] === 'login') {
      queueMicrotask(() => callback(new Error('status unavailable')));
      return { kill() {} };
    }
    return execFile(file, args, options, callback);
  };
  const runtime = createLimitsRuntime({ limitProviders: ['antigravity'], deviceId: 'desktop-A' }, {
    ...deps, autoStart: false, autoRetry: false, antigravityCliQuota: service.readQuota
  });
  t.after(() => runtime.stop());
  const refresh = async () => {
    await runtime.refresh({ provider: 'antigravity' }, 'credential-change');
    return runtime.getSnapshot().providers.map(row => [row.accountEmail || '', row.status, row.windows[0]?.remainingPercent]).sort();
  };
  const identified = [['a@example.test', 'ok', 30], ['b@example.test', 'ok', 80]];
  assert.deepEqual(await refresh(), identified);
  homes.clear();
  // agy understands this live login, but the desktop credential adapter cannot parse it.
  writePrivateJsonAtomic(tokenFile, { id_token_email: 'a@example.test', auth_method: 'unsupported' });
  anonymous = true;
  const rows = await refresh();
  assert.equal(homes.size, 0);
  assert.deepEqual(rows, [['', 'ok', 30], ['a@example.test', 'unavailable', 30], ['b@example.test', 'unavailable', 80]]);
  anonymous = false;
  assert.deepEqual(await refresh(), identified);
  assert.equal(homes.size, 1);
});

test('the CLI deadline counts saved batches and reserves space for an unsaved live login', async t => {
  const { providerPhysicalBoundMs } = require('../../src/shared/limits/collector');
  const { service, add } = quotaFixture(t);
  const bound = mode => providerPhysicalBoundMs('antigravity', { antigravityQuotaSource: mode },
    { antigravityCliBatchCount: () => service.quotaBatchCount() });
  const base = bound('cli');
  for (let i = 0; i < 6; i++) await add('member' + i + '@example.test');
  assert.equal(bound('cli'), 3 * base);
  assert.equal(bound('auto'), base);
  assert.equal(bound('oauth'), base);
});

function cliIpc(service, runtime = null, getQuotaSource = () => 'cli', getLinkedAccounts = () => []) {
  const { registerCliAccounts } = require('../../src/electron/providers/antigravity/cliIpc');
  const { createLimitInvalidationQueue } = require('../../src/electron/deviceRuntimeCoordinator');
  const limitInvalidations = createLimitInvalidationQueue(() => runtime);
  const handlers = new Map();
  const sender = { mainFrame: {} };
  const event = { sender, senderFrame: sender.mainFrame };
  const win = { webContents: sender, isDestroyed: () => false };
  registerCliAccounts({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    getWindow: () => win, getService: () => service, getQuotaSource, getLinkedAccounts,
    queueLimitInvalidation: limitInvalidations.queueLimitInvalidation,
    clearLimits: (scope, reason) => runtime?.clearLimits(scope, reason)
  });
  const invoke = (name, ...args) => handlers.get('antigravity:' + name)(event, ...args);
  return { handlers, event, win, invoke, limitInvalidations, activate(next) {
    runtime = next;
    if (next) return limitInvalidations.drainPendingLimitInvalidations(next);
  } };
}

test('only the main window top frame can access any CLI account handler', async () => {
  const { handlers, event, win, invoke } = cliIpc({ state: async () => 'allowed' });
  assert.equal(await invoke('cliAccounts'), 'allowed');
  const dashboard = { mainFrame: {} };
  assert.equal(handlers.size, 5);
  for (const handler of handlers.values()) {
    for (const denied of [{ sender: dashboard, senderFrame: dashboard.mainFrame },
      { ...event, senderFrame: {} }, { ...event, senderFrame: null }]) {
      assert.throws(() => handler(denied), /requires the main window/);
    }
  }
  win.isDestroyed = () => true;
  assert.throws(() => invoke('cliAccounts'), /requires the main window/);
});

test('CLI account IPC checks the current Add and shared Remove source in main', async t => {
  const { service, add, tokenFile } = quotaFixture(t);
  const shared = await add('shared@example.test');
  const standalone = await add('standalone@example.test');
  writePrivateJsonAtomic(tokenFile, login('new@example.test'));
  let mode = 'cli';
  const { invoke } = cliIpc(service, null, () => mode, () => [{ accountEmail: 'shared@example.test', enabled: false }]);
  for (mode of ['auto', 'oauth']) {
    assert.equal((await invoke('addCliAccount')).ok, false);
    assert.equal((await invoke('removeCliAccount', shared, 'other@example.test')).ok, false);
    assert.deepEqual((await invoke('cliAccounts')).accounts.map(row => row.id), [shared, standalone]);
  }
  assert.ok((await invoke('removeCliAccount', standalone)).ok);
  assert.equal((await invoke('switchCliAccount', shared)).activeId, shared);
  mode = 'cli';
  assert.ok((await invoke('removeCliAccount', shared)).ok);
  assert.ok((await invoke('addCliAccount')).ok);
});

for (const boundary of ['file', 'directory']) {
  test(`CLI account changes notify Limits only after rename when ${boundary} sync fails`, { skip: process.platform === 'win32' && boundary === 'directory' }, async t => {
    const { service, credentialStore, add, tokenFile } = quotaFixture(t);
    const b = await add('b@example.test');
    const a = await add('a@example.test');
    const before = await service.state();
    const key = before.accounts.find(row => row.id === b).accountKey;
    const cleared = [];
    let refreshes = 0;
    const { invoke } = cliIpc(service, {
      clearLimits: scope => cleared.push(scope.accountKey),
      refreshLimits: async () => { refreshes++; }
    });
    credentialStore.fs = {
      ...fs,
      fsyncSync(fd) {
        if (fs.fstatSync(fd).isDirectory() === (boundary === 'directory')) throw new Error('sync failed');
        fs.fsyncSync(fd);
      }
    };
    const result = await invoke('removeCliAccount', b);
    assert.equal(result.ok, false);
    assert.equal(result.errorCode, 'credentialStorageUnavailable');
    const committed = boundary === 'directory';
    assert.deepEqual((await service.state()).accounts.map(row => row.id), committed ? [a] : [b, a]);
    assert.deepEqual(cleared, committed ? [key] : []);
    assert.equal(refreshes, committed ? 1 : 0);

    const live = login('c@example.test');
    writePrivateJsonAtomic(tokenFile, live);
    assert.equal((await invoke('addCliAccount')).errorCode, 'credentialStorageUnavailable');
    assert.equal(refreshes, committed ? 2 : 0);
    assert.deepEqual(cleared, committed ? [key] : []);

    // A failed backup of a new live login must still stop the switch.
    const departing = login('d@example.test');
    writePrivateJsonAtomic(tokenFile, departing);
    assert.equal((await invoke('switchCliAccount', a)).errorCode, 'credentialStorageUnavailable');
    assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile)), departing);
  });
}

test('removing the last inactive CLI copy retires only its quota even if the next probe fails', async t => {
  const { createLimitsRuntime } = require('../../src/shared/limits/runtime');
  const { service, deps, add } = quotaFixture(t);
  const b = await add('b@example.test');
  const settings = { limitProviders: ['antigravity'], antigravityQuotaSource: 'cli' };
  let offline = false;
  const runtime = createLimitsRuntime(settings, { ...deps, autoStart: false, autoRetry: false,
    antigravityCliQuota: (...args) => offline ? null : service.readQuota(...args) });
  t.after(() => runtime.stop());
  const scope = { provider: 'antigravity' };
  await runtime.refresh(scope, 'manual');
  const rows = () => runtime.getSnapshot().providers;
  assert.equal(rows().length, 1);
  const key = rows()[0].accountKey;
  runtime.clear({ ...scope, accountKey: key }, 'account-removed');
  assert.equal(rows()[0].accountKey, key);
  const { invoke } = cliIpc(service, { clearLimits: runtime.clear, refreshLimits: async () => {} });
  const home = deps.env.HOME;
  writePrivateJsonAtomic(path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), login('a@example.test'));
  await runtime.refresh(scope, 'credential-change');
  assert.equal(rows().length, 2);
  await invoke('removeCliAccount', b);
  assert.deepEqual(rows().map(row => row.accountEmail), ['a@example.test']);
  offline = true;
  await runtime.refresh(scope, 'credential-change');
  assert.ok(!rows().some(row => row.accountKey === key));
});

test('explicit CLI removal clears only the removed quota when live identity is unavailable', async t => {
  const { createLimitsRuntime } = require('../../src/shared/limits/runtime');
  const { service, deps, tokenFile, add } = quotaFixture(t);
  const b = await add('b@example.test');
  writePrivateJsonAtomic(tokenFile, login('a@example.test'));
  const runtime = createLimitsRuntime({ limitProviders: ['antigravity'], antigravityQuotaSource: 'cli' }, {
    ...deps, autoStart: false, autoRetry: false, antigravityCliQuota: service.readQuota
  });
  t.after(() => runtime.stop());
  const refresh = () => runtime.refresh({ provider: 'antigravity' }, 'credential-change');
  const rows = () => runtime.getSnapshot().providers.map(row => row.accountEmail).sort();
  await refresh();
  assert.deepEqual(rows(), ['a@example.test', 'b@example.test']);
  writePrivateJsonAtomic(tokenFile, { auth_method: 'unsupported' });
  const { invoke } = cliIpc(service, { clearLimits: runtime.clear, refreshLimits: async () => {} });
  assert.ok((await invoke('removeCliAccount', b)).ok);
  await refresh();
  assert.deepEqual(rows(), ['a@example.test']);
});

test('an unknown login retains both saved and unsaved quota until confirmed logout', async t => {
  const { createLimitsRuntime } = require('../../src/shared/limits/runtime');
  const { service, deps, tokenFile, add } = quotaFixture(t);
  await add('b@example.test');
  writePrivateJsonAtomic(tokenFile, login('a@example.test'));
  const runtime = createLimitsRuntime({ limitProviders: ['antigravity'] }, {
    ...deps, autoStart: false, autoRetry: false, antigravityCliQuota: service.readQuota
  });
  t.after(() => runtime.stop());
  const read = async () => {
    await runtime.refresh({ provider: 'antigravity' }, 'credential-change');
    return runtime.getSnapshot().providers.map(row => [row.accountEmail, row.status, row.windows[0]?.remainingPercent]).sort();
  };
  assert.deepEqual(await read(), [['a@example.test', 'ok', 30], ['b@example.test', 'ok', 80]]);
  fs.unlinkSync(tokenFile);
  fs.mkdirSync(tokenFile);
  assert.deepEqual(await read(), [['a@example.test', 'unavailable', 30], ['b@example.test', 'unavailable', 80]]);
  fs.rmdirSync(tokenFile);
  assert.deepEqual(await read(), [['b@example.test', 'ok', 80]]);
});

async function checkIsolatedRenewals(t, rotate) {
  let generation = 0;
  const { service, restart, tokenFile, deps, add } = quotaFixture(t, (email, file) => {
    if (email.startsWith('a')) {
      const updated = login(email, 'renewal-' + ++generation);
      if (rotate) {
        updated.token.refresh_token = 'rotated-' + generation;
        // A CLI can serialize the same login differently from the file store.
        fs.writeFileSync(file, JSON.stringify(updated));
      } else {
        updated.token.expiry = '2030-01-0' + generation + 'T12:00:00Z';
        writePrivateJsonAtomic(file, updated);
      }
    }
  });
  const b = await add('b@example.test');
  const initial = login('a@example.test');
  initial.token.expiry = '2029-12-31T00:00:00Z';
  writePrivateJsonAtomic(tokenFile, initial);
  const a = (await service.addAccount()).activeId;
  const renewWhileInactive = async () => {
    // Only a confirmed logout permits probing every saved account.
    fs.unlinkSync(tokenFile);
    await service.readQuota(deps, true);
    await restart().readQuota(deps, true);
    if (!rotate) writePrivateJsonAtomic(tokenFile, initial);
  };
  const resumed = restart();
  const roundTrip = async () => {
    assert.equal((await resumed.switchTo(b)).ok, true);
    assert.equal((await resumed.switchTo(a)).ok, true);
    return JSON.parse(fs.readFileSync(tokenFile)).token.access_token;
  };
  await renewWhileInactive();
  assert.equal(await roundTrip(), 'renewal-2');
  await renewWhileInactive();
  assert.equal(await roundTrip(), 'renewal-4');
  await renewWhileInactive();
  const external = login('a@example.test', 'external');
  external.token.expiry = initial.token.expiry;
  external.token.refresh_token = 'external-grant';
  writePrivateJsonAtomic(tokenFile, external);
  assert.equal(await roundTrip(), 'external');
}

test('the newest expiry for the same grant survives restart but an external sign-in wins', t => checkIsolatedRenewals(t, false));
test('isolated grant rotations survive restart and repeated switches but an external sign-in wins', t => checkIsolatedRenewals(t, true));

test('an unreadable saved entry cannot suppress a working live CLI quota', async t => {
  const { service, storage, deps, add, tokenFile } = quotaFixture(t);
  await add('b@example.test');
  writePrivateJsonAtomic(tokenFile, login('a@example.test'));
  storage.decryptStringAsync = () => { throw new Error('locked'); };
  const { fetchAntigravityLimits } = require('../../src/shared/limits/collector');
  const rows = await fetchAntigravityLimits({}, { ...deps, antigravityCliQuota: service.readQuota });
  assert.equal(rows[0]?.accountEmail, 'a@example.test');
  assert.equal(rows[0]?.windows[0]?.remainingPercent, 30);
});

test('Linux replacement checks the physical collection and hands the checked path to the writer', async t => {
  let collection = '/default';
  const writes = [];
  const keyring = {
    read: () => ({ contents: null, collection }),
    write: (_contents, checked) => { writes.push(checked); }
  };
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-collection-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = createCliCredentialStore({ home, platform: 'linux', env: { DBUS_SESSION_BUS_ADDRESS: 'fixture' }, keyring });
  const initial = await store.read();
  collection = '/login';
  await assert.rejects(store.replace(initial, 'new'), { code: 'cliLoginChanged' });
  assert.deepEqual(writes, []);
  await store.replace(await store.read(), 'new');
  assert.deepEqual(writes, ['/login']);
});

test('Auto keeps live CLI quota when saving the departing login prevents a switch', async t => {
  const { createLimitsRuntime } = require('../../src/shared/limits/runtime');
  const { service, tokenFile, deps, add, credentialStore, refreshes } = quotaFixture(t, undefined, {
    onSwitched: () => runtime.clear({ provider: 'antigravity', source: 'cli' }, 'system-account-switch')
  });
  const b = await add('b@example.test');
  const a = login('a@example.test');
  writePrivateJsonAtomic(tokenFile, a);
  const runtime = createLimitsRuntime({ limitProviders: ['antigravity'], antigravityQuotaSource: 'auto' },
    { ...deps, autoStart: false, autoRetry: false, antigravityCliQuota: service.readQuota });
  t.after(() => runtime.stop());
  await runtime.refresh({ provider: 'antigravity' }, 'manual');
  const before = runtime.getSnapshot().providers;
  assert.equal(before[0].accountEmail, a.id_token_email);
  assert.ok(before[0].windows.length);
  t.mock.method(credentialStore, 'writeDocument', () => { throw new Error('read only'); });
  assert.deepEqual(await service.switchTo(b), { ok: false, errorCode: 'credentialStorageUnavailable' });
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile)), a);
  assert.deepEqual(runtime.getSnapshot().providers, before);
  assert.equal(refreshes(), 0);
});

for (const phase of ['initial read', 'recheck after a live probe']) {
  test(`cancelling a re-login does not wait for the keyring ${phase}`, async t => {
    const a = 'a@example.test';
    const status = Promise.withResolvers();
    const started = Promise.withResolvers();
    const pending = Promise.withResolvers();
    let reads = 0;
    const { service, credentialStore } = fixture(t, {
      env: {}, platform: 'darwin',
      keyring: {
        read() {
          if (++reads === 1 && phase !== 'initial read') return JSON.stringify(login(a));
          started.resolve();
          return pending.promise;
        },
        write: () => assert.fail('unexpected write')
      },
      readEmail: () => status.promise,
      login: async () => parseCliCredential(JSON.stringify(login(a, 'browser')))
    });
    const checking = phase !== 'initial read' && service.state();
    const adding = service.addAccount();
    await new Promise(resolve => setImmediate(resolve));
    status.resolve(a);
    await checking;
    await started.promise;
    service.cancelLogin();
    const result = await Promise.race([adding, new Promise(resolve => setImmediate(resolve))]);
    pending.reject(credentialError('cliStoreUnavailable'));
    await adding;
    assert.deepEqual(result, { ok: false, errorCode: 'cancelled' });
    assert.equal(fs.existsSync(credentialStore.filePath), false);
  });
}

test('switch stops the live usage command and waits for exit before clearing quota', async t => {
  const started = Promise.withResolvers();
  let killed = false;
  let cleared = false;
  const { service, tokenFile, deps, add } = quotaFixture(t, undefined, {
    onSwitched: () => { cleared = true; }
  });
  const b = await add('b@example.test');
  const a = login('a@example.test');
  writePrivateJsonAtomic(tokenFile, a);
  const execFile = deps.execFile;
  deps.execFile = (command, args, options, callback) => {
    if (args[0] !== 'usage') return execFile(command, args, options, callback);
    started.resolve(() => callback(new Error('killed')));
    return { kill: () => { killed = true; } };
  };
  const quota = assert.rejects(service.readQuota({ ...deps, signal: new AbortController().signal }), { name: 'AbortError' });
  const exit = await started.promise;
  const switching = service.switchTo(b);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(killed, true);
  assert.equal(cleared, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile)), a);
  exit();
  await quota;
  assert.ok((await switching).ok);
  assert.equal(cleared, true);
});

test('switch cancels a Settings login check and saves the departing login after it exits', async t => {
  const started = Promise.withResolvers();
  const status = Promise.withResolvers();
  const a = 'a@example.test';
  const b = 'b@example.test';
  const { service, tokenFile } = fixture(t, {
    readEmail: signal => { started.resolve(signal); return status.promise; },
    login: async () => parseCliCredential(JSON.stringify(login(b)))
  });
  writePrivateJsonAtomic(tokenFile, login(a));
  const reading = service.state();
  const signal = await started.promise;
  const saved = await service.addAccount();
  const switching = service.switchTo(saved.accounts[0].id);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(signal?.aborted, true);
  // The status process started before the first saved account. It can
  // renew A even after the quota runtime has cancelled its own probes.
  const renewed = login(a, 'renewed-during-status');
  writePrivateJsonAtomic(tokenFile, renewed);
  status.resolve(a);
  await reading;
  const switched = await switching;
  assert.equal(switched.activeEmail, b);
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile)), login(b));
  assert.ok((await service.switchTo(saved.activeId)).ok);
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile)), renewed);
});

test('switch restores a renewed saved login after a confirmed logout', async t => {
  const original = login('a@example.test');
  const rotated = login(original.id_token_email, 'renewed');
  rotated.token.refresh_token = 'rotated-grant';
  const { service, tokenFile, deps, add, homes } = quotaFixture(t, (_, file) => {
    writePrivateJsonAtomic(file, rotated);
  });
  const a = await add(original.id_token_email);
  fs.unlinkSync(tokenFile);
  await service.readQuota(deps, true);
  assert.ok([...homes].every(home => !fs.existsSync(home)));
  assert.ok((await service.switchTo(a)).ok);
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile)), rotated);
});

test('switch preserves an unrelated isolated renewal before cancelling the CLI refresh', async t => {
  const controller = new AbortController();
  const started = Promise.withResolvers();
  const rotated = login('c@example.test', 'renewed');
  rotated.token.refresh_token = 'rotated-grant';
  const { service, restart, tokenFile, deps, add, homes } = quotaFixture(t, (email, file, answer) => {
    if (email !== rotated.id_token_email) return false;
    writePrivateJsonAtomic(file, rotated);
    started.resolve(answer);
    return true;
  }, { onSwitched: () => controller.abort() });
  const c = await add(rotated.id_token_email);
  await add('d@example.test');
  // B is in the next batch, so no target probe can incidentally delay the switch.
  const b = await add('b@example.test');
  writePrivateJsonAtomic(tokenFile, login('a@example.test'));
  const quota = service.readQuota({ ...deps, signal: controller.signal }, true).catch(error => {
    assert.equal(error.name, 'AbortError');
  });
  const finish = await started.promise;
  const switching = service.switchTo(b);
  await new Promise(resolve => setImmediate(resolve));
  finish();
  assert.equal((await switching).activeId, b);
  await quota;
  assert.ok((await restart().switchTo(c)).ok);
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile)), rotated);
  assert.equal(homes.size, 2);
  assert.ok([...homes].every(home => !fs.existsSync(home)));
});

test('unknown live identity never rotates a saved copy of the same grant', async t => {
  const { service, add, deps, tokenFile, homes } = quotaFixture(t, (email, file) => {
    const rotated = login(email, 'isolated');
    rotated.token.refresh_token = 'rotated';
    writePrivateJsonAtomic(file, rotated);
  });
  const b = await add('b@example.test');
  const a = await add('a@example.test');
  const live = login('a@example.test', 'different-access');
  writePrivateJsonAtomic(tokenFile, live);
  fs.renameSync(tokenFile, tokenFile + '.held');
  fs.mkdirSync(tokenFile);
  await service.readQuota(deps, true);
  fs.rmdirSync(tokenFile);
  fs.renameSync(tokenFile + '.held', tokenFile);
  assert.ok((await service.switchTo(b)).ok);
  assert.ok((await service.switchTo(a)).ok);
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile)), live);
  assert.equal(homes.size, 0);
});

test('a refused switch preserves a legacy renewal when the old live login resurfaces', async t => {
  const original = login('a@example.test');
  const rotated = login('a@example.test', 'renewed');
  rotated.token.refresh_token = 'rotated';
  let native = JSON.stringify(original);
  let refuse = true;
  const { service, restart, credentialStore, storage, refreshes } = fixture(t, {
    env: {}, platform: 'darwin', keyring: {
      read: () => native,
      write(value) {
        if (refuse) throw credentialError('cliLoginChanged');
        native = value;
      }
    }
  });
  const a = (await service.addAccount()).activeId;
  native = JSON.stringify(login('b@example.test'));
  const b = (await service.addAccount()).activeId;
  const document = credentialStore.readDocument();
  const renewalSeed = parseCliCredential(JSON.stringify(original)).tokenFingerprint;
  const wrapped = JSON.stringify({ contents: JSON.stringify(rotated), renewalSeed });
  document.credentials.providers.antigravity.cliAccounts[0] = (await storage.encryptStringAsync(wrapped)).toString('base64');
  credentialStore.writeDocument(document);
  assert.equal((await service.switchTo(a)).errorCode, 'cliLoginChanged');
  refuse = false;
  native = JSON.stringify(original);
  const resumed = restart();
  assert.ok((await resumed.switchTo(b)).ok);
  assert.ok((await resumed.switchTo(a)).ok);
  assert.deepEqual(JSON.parse(native), rotated);
  assert.equal(refreshes(), 2);
});

test('refresh requested during a switch waits for the new login before starting any probes', async t => {
  const started = Promise.withResolvers();
  let waiting = true;
  const { service, add, deps, tokenFile } = quotaFixture(t, (email, _, answer) => {
    if (waiting && email.startsWith('b')) {
      waiting = false;
      started.resolve(answer);
      return true;
    }
  });
  const b = await add('b@example.test');
  writePrivateJsonAtomic(tokenFile, login('a@example.test'));
  const first = service.readQuota(deps, true);
  const finish = await started.promise;
  const switching = service.switchTo(b);
  const second = service.readQuota(deps, true);
  await new Promise(resolve => setImmediate(resolve));
  finish();
  await first;
  assert.ok((await switching).ok);
  assert.equal((await second)[0].accountEmail, 'b@example.test');
});

test('switch prevents a refresh preparing its CLI environment from launching a late target probe', async t => {
  const { service, deps, homes, add, tokenFile } = quotaFixture(t);
  const b = await add('b@example.test');
  await add('a@example.test');
  const preparing = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const quota = service.readQuota({ ...deps, resolveLimitsCliEnv: async env => {
    preparing.resolve();
    await resume.promise;
    return env;
  } }, true);
  await preparing.promise;
  const switching = service.switchTo(b);
  resume.resolve();
  await quota;
  assert.ok((await switching).ok);
  assert.equal(homes.size, 0);
  assert.equal(JSON.parse(fs.readFileSync(tokenFile)).id_token_email, 'b@example.test');
  const next = await service.readQuota(deps, true);
  assert.equal(next[0].accountEmail, 'b@example.test');
  assert.equal(homes.size, 1);
});

test('switch waits for its target renewal even when an overlapping check finishes first', async t => {
  const started = Promise.withResolvers();
  let probes = 0;
  const { service, tokenFile, deps, add } = quotaFixture(t, (email, file, answer) => {
    if (!email.startsWith('b') || ++probes > 1) return false;
    writePrivateJsonAtomic(file, login(email, 'renewed-before-switch'));
    started.resolve(answer);
    return true;
  });
  const b = await add('b@example.test');
  await add('a@example.test');
  const pending = service.readQuota(deps, true);
  const finish = await started.promise;
  await service.readQuota(deps, true);
  assert.equal(probes, 2);
  const switched = service.switchTo(b);
  await new Promise(resolve => setImmediate(resolve));
  finish();
  await pending;
  assert.equal((await switched).ok, true);
  assert.equal(JSON.parse(fs.readFileSync(tokenFile)).token.access_token, 'renewed-before-switch');
});

// A replacement runtime inherits the last snapshot. Force its first refresh
// offline so a fresh quota cannot hide a lost or over-broad clear.
for (const oauthAction of ['remove', 'disable', 'disable then re-enable']) {
  for (const cliAction of ['switch', 'add', 'remove', 'remove shared']) {
    test(`runtime replacement: OAuth ${oauthAction} and CLI ${cliAction} preserve unrelated quota`, async t => {
      const { createLimitsRuntime } = require('../../src/shared/limits/runtime');
      const { accountKey } = require('../../src/shared/providers/antigravity/oauth');
      const { createAntigravityAccountService } = require('../../src/electron/providers/antigravity/accountService');
      const provider = 'antigravity';
      const shared = cliAction === 'remove shared';
      const a = 'a@example.test';
      const b = 'b@example.test';
      const { service, add, deps, tokenFile } = quotaFixture(t);
      const target = await add(b);
      writePrivateJsonAtomic(tokenFile, login(a));
      const { invoke, activate, limitInvalidations } = cliIpc(service);
      deps.execFile = (_, args, options, callback) => {
        queueMicrotask(() => callback(new Error('offline')));
        return { kill() {} };
      };
      let linked = [{ id: 'linked', accountEmail: shared ? b : 'linked@example.test' }];
      const oauth = createAntigravityAccountService({
        slotPersistence: { accounts: () => linked, commit: async rows => { linked = rows; } },
        pushSettingsToRenderer() {}, sendAntigravityAccountsPush() {},
        queueLimitInvalidation: limitInvalidations.queueLimitInvalidation
      });

      // Removing the CLI copy first exposes the linked copy on a shared row.
      if (shared) await invoke('removeCliAccount', target);
      const result = oauthAction === 'remove' ? await oauth.removeAntigravityManagedAccount('linked')
        : await oauth.setAntigravityManagedAccountEnabled('linked', false);
      assert.ok(result.ok);
      if (oauthAction === 'disable then re-enable') {
        assert.ok((await oauth.setAntigravityManagedAccountEnabled('linked', true)).ok);
      }
      if (cliAction === 'switch') {
        await limitInvalidations.queueLimitInvalidation({ provider, source: 'cli' }, 'system-account-switch', { clear: true, refresh: false });
        await limitInvalidations.queueLimitInvalidation({ provider }, 'system-account-switch');
      }
      if (cliAction === 'add') await invoke('addCliAccount');
      if (cliAction === 'remove') await invoke('removeCliAccount', target);

      const previousLimits = { providers: [a, b].map((accountEmail, i) => ({
        provider, source: 'cli', status: 'ok', accountEmail, accountKey: accountKey(accountEmail),
        windows: [{ kind: 'weekly', label: 'Gemini', usedPercent: i ? 20 : 70 }]
      })) };
      const runtime = createLimitsRuntime({ limitProviders: [provider], antigravityQuotaSource: 'cli', previousLimits }, {
        ...deps, autoStart: false, autoRetry: false, antigravityCliQuota: service.readQuota
      });
      t.after(() => runtime.stop());
      assert.deepEqual(runtime.getSnapshot().providers.map(row => row.windows[0].remainingPercent).sort(), [30, 80]);
      await activate({ clearLimits: runtime.clear, refreshLimits: runtime.refresh });
      const rows = runtime.getSnapshot().providers.map(row => [row.accountEmail, row.status, row.windows[0]?.remainingPercent]).sort();
      const expected = [[a, 'unavailable', 30]];
      if (cliAction === 'switch' || cliAction === 'add') expected.push([b, 'unavailable', 80]);
      assert.deepEqual(rows, expected);
    });
  }
}

test('a switch during runtime replacement clears anonymous quota before the next offline refresh', async t => {
  const { createLimitsRuntime } = require('../../src/shared/limits/runtime');
  const { cliDeviceKey } = require('../../src/shared/providers/antigravity/cliDeviceKey');
  const { activate, limitInvalidations } = cliIpc({});
  const provider = 'antigravity';
  const deviceId = 'local';
  const previousLimits = { providers: [{
    provider, source: 'cli', status: 'ok', accountKey: cliDeviceKey(deviceId),
    windows: [{ kind: 'weekly', usedPercent: 20 }]
  }] };
  const runtime = createLimitsRuntime({ limitProviders: [provider], deviceId, previousLimits }, {
    autoStart: false, autoRetry: false, antigravityCliQuota: async () => null
  });
  t.after(() => runtime.stop());
  assert.equal(runtime.getSnapshot().providers[0].windows[0].remainingPercent, 80);
  await limitInvalidations.queueLimitInvalidation({ provider, source: 'cli' }, 'system-account-switch', { clear: true, refresh: false });
  await limitInvalidations.queueLimitInvalidation({ provider }, 'system-account-switch');
  await limitInvalidations.queueLimitInvalidation({ provider }, 'credential-change');
  await activate({ clearLimits: runtime.clear, refreshLimits: runtime.refresh });
  assert.ok(!runtime.getSnapshot().providers.some(row => row.windows.length));
});

test('a queued refresh reconciles removals with saved and external logins even offline', async t => {
  const { service, add, tokenFile, deps } = quotaFixture(t);
  const b = await add('b@example.test');
  const c = await add('c@example.test');
  const d = await add('d@example.test');
  writePrivateJsonAtomic(tokenFile, login('a@example.test'));
  const { invoke, activate } = cliIpc(service);
  for (const id of [b, c, d]) await invoke('removeCliAccount', id);
  writePrivateJsonAtomic(tokenFile, login('c@example.test'));
  assert.ok((await invoke('addCliAccount')).ok);
  writePrivateJsonAtomic(tokenFile, login('d@example.test'));
  const { createLimitsRuntime } = require('../../src/shared/limits/runtime');
  const { accountKey } = require('../../src/shared/providers/antigravity/oauth');
  const previousLimits = { providers: ['b', 'c', 'd'].map(name => ({
    provider: 'antigravity', source: 'cli', status: 'ok', accountEmail: name + '@example.test',
    accountKey: accountKey(name + '@example.test'), windows: [{ kind: 'weekly', usedPercent: 20 }]
  })) };
  const runtime = createLimitsRuntime({ limitProviders: ['antigravity'], previousLimits }, {
    ...deps, autoStart: false, autoRetry: false, antigravityCliQuota: service.readQuota,
    execFile(_, args, options, callback) {
      queueMicrotask(() => callback(new Error('offline')));
      return { kill() {} };
    }
  });
  t.after(() => runtime.stop());
  await activate({ clearLimits: () => assert.fail('obsolete removal'), refreshLimits: runtime.refresh });
  assert.deepEqual(runtime.getSnapshot().providers.map(row => row.accountEmail).sort(), ['c@example.test', 'd@example.test']);
});

test('deferred CLI removal preserves an unknown login or a successor using OAuth', async t => {
  for (const mode of ['cli', 'auto', 'oauth']) {
    const { service, add, tokenFile } = quotaFixture(t);
    const b = await add('b@example.test');
    await add('a@example.test');
    let source = 'cli';
    const { invoke, activate } = cliIpc(service, null, () => source);
    await invoke('removeCliAccount', b);
    source = mode;
    if (mode === 'cli') writePrivateJsonAtomic(tokenFile, { unsupported: true });
    const cleared = [];
    await activate({ clearLimits: scope => cleared.push(scope), refreshLimits() {} });
    assert.deepEqual(cleared, []);
  }
});

test('startup reclaims abandoned quota homes only for the locked app profile', t => {
  const { prepareCliHomes } = require('../../src/electron/providers/antigravity/cliLogin');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-agy-cleanup-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const prefix = prepareCliHomes('first', tmp);
  const abandoned = fs.mkdtempSync(prefix);
  fs.writeFileSync(path.join(abandoned, 'fixture'), 'fixture');
  const other = fs.mkdtempSync(prepareCliHomes('second', tmp));
  fs.mkdirSync(prefix + 'unrelated');
  prepareCliHomes('first', tmp);
  assert.equal(fs.existsSync(abandoned), false);
  assert.ok(fs.existsSync(other));
  assert.ok(fs.existsSync(prefix + 'unrelated'));
});

test('removing a CLI login locked since Settings listed it survives restart and clears only its quota', async t => {
  const { service, restart, storage, tokenFile, add } = quotaFixture(t);
  const a = await add('a@example.test');
  const b = await add('b@example.test');
  const cleared = [];
  const { invoke } = cliIpc(service, { clearLimits: scope => cleared.push(scope), refreshLimits: async () => {} });
  const [listed] = (await invoke('cliAccounts')).accounts;
  assert.equal(listed.id, a);
  const decrypt = storage.decryptStringAsync;
  storage.decryptStringAsync = async () => { throw new Error('locked'); };
  const result = await invoke('removeCliAccount', listed.id, listed.accountEmail);
  assert.ok(result.ok && result.hasUnreadable);
  storage.decryptStringAsync = decrypt;
  assert.deepEqual((await restart().state()).accounts.map(row => row.id), [b]);
  assert.deepEqual(cleared, [{ provider: 'antigravity', source: 'cli', accountKey: listed.accountKey }]);
  assert.equal(JSON.parse(fs.readFileSync(tokenFile)).id_token_email, 'b@example.test');
});

test('an older locked copy cannot restore a removed account when storage recovers', async t => {
  const { service, restart, storage, credentialStore, tokenFile, add } = quotaFixture(t);
  const a = await add('a@example.test');
  const c = await add('c@example.test');
  const locked = credentialStore.readDocument().credentials.providers.antigravity.cliAccounts;
  const decrypt = storage.decryptStringAsync;
  storage.decryptStringAsync = async bytes => {
    if (locked.includes(bytes.toString('base64'))) throw new Error('locked');
    return decrypt(bytes);
  };
  writePrivateJsonAtomic(tokenFile, login('a@example.test', 'new-access'));
  assert.equal((await service.addAccount()).activeId, a);
  writePrivateJsonAtomic(tokenFile, login('b@example.test'));
  const removed = await service.remove(a);
  assert.ok(removed.ok && removed.hasUnreadable);
  storage.decryptStringAsync = decrypt;
  const recovered = restart();
  assert.deepEqual((await recovered.state()).accounts.map(row => row.id), [c]);
  assert.equal((await recovered.switchTo(a)).errorCode, 'cliAccountMissing');
  assert.equal(await add('a@example.test'), a);
  assert.deepEqual((await restart().state()).accounts.map(row => row.id), [c, a]);
  const provider = credentialStore.readDocument().credentials.providers.antigravity;
  assert.equal(provider.cliAccounts.length, 2);
  assert.equal(provider.removedCliAccountIds, undefined);
});

test('a corrupt saved login stays encrypted while healthy CLI accounts remain usable', async t => {
  const { service, credentialStore, add, deps, tokenFile } = quotaFixture(t);
  const a = await add('a@example.test');
  await add('b@example.test');
  const document = credentialStore.readDocument();
  // Mix a previous-version renewal wrapper with an unreadable entry.
  const records = document.credentials.providers.antigravity.cliAccounts;
  const contents = Buffer.from(records[0], 'base64').reverse().toString();
  records[0] = Buffer.from(JSON.stringify({ contents, renewalSeed: 'legacy' })).reverse().toString('base64');
  const opaque = Buffer.from('unreadable fixture').toString('base64');
  document.credentials.providers.antigravity.cliAccounts[1] = opaque;
  credentialStore.writeDocument(document);
  writePrivateJsonAtomic(tokenFile, login('c@example.test'));
  const state = await service.state();
  assert.equal(state.ok, true);
  assert.equal(state.hasUnreadable, true);
  assert.deepEqual(state.accounts.map(row => row.id), [a]);
  assert.ok(!JSON.stringify(state).includes(opaque));
  const quota = await service.readQuota(deps, true);
  assert.deepEqual(quota.partialReadings.map(row => row.accountEmail), ['c@example.test', 'a@example.test']);
  assert.ok((await service.switchTo(a)).ok);
  assert.ok((await service.remove(a)).ok);
  assert.ok(await add('d@example.test'));
  assert.ok(credentialStore.readDocument().credentials.providers.antigravity.cliAccounts.includes(opaque));
  assert.deepEqual((await service.state()).accounts.map(row => row.accountEmail), ['c@example.test', 'd@example.test']);
});

test('one capability check per refresh and one status per CLI login across batches', async t => {
  const { service, add, deps, tokenFile } = quotaFixture(t);
  for (let i = 0; i < 6; i++) await add('member' + i + '@example.test');
  writePrivateJsonAtomic(tokenFile, login('live@example.test'));
  const counts = {};
  const execFile = deps.execFile;
  deps.execFile = (file, args, ...rest) => {
    counts[args[0]] = (counts[args[0]] || 0) + 1;
    return execFile(file, args, ...rest);
  };
  for (let i = 1; i <= 2; i++) {
    const rows = await service.readQuota(deps, true);
    assert.equal(rows.filter(row => row.windows.length).length, 7);
    assert.deepEqual(counts, { '--version': i, help: i, login: 7 * i, usage: 7 * i });
  }
});

test('cancelling during async encryption never publishes a late login', async t => {
  const { service, storage, tokenFile, credentialStore } = fixture(t);
  writePrivateJsonAtomic(tokenFile, login('alice@example.test'));
  const started = Promise.withResolvers();
  const pending = Promise.withResolvers();
  storage.encryptStringAsync = () => { started.resolve(); return pending.promise; };
  const adding = service.addAccount();
  await started.promise;
  service.cancelLogin();
  assert.deepEqual(await adding, { ok: false, errorCode: 'cancelled' });
  pending.resolve(Buffer.from('late'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fs.existsSync(credentialStore.filePath), false);
});
