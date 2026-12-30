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
    }) });
  return { tokenFile, credentialStore, storage, service: restart(), restart };
}

test('saves CLI accounts, restores a selected login, and preserves the departing login', async (t) => {
  const { service, tokenFile, credentialStore } = fixture(t);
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
  assert.equal((await service.switchTo(savedSecond.activeId)).activeId, savedSecond.activeId);
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile, 'utf8')), renewedSecond);
  assert.deepEqual(credentialStore.readAntigravityCredential('linked-google'), { refreshToken: 'fixture-linked' });

  const removed = await service.remove(savedSecond.activeId);
  assert.equal(removed.removedAccountKey, removed.activeAccountKey);
  assert.deepEqual(removed.accounts.map(row => row.accountEmail), [first.id_token_email]);
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile, 'utf8')), renewedSecond);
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

test('an unavailable encryption backend never stores a plaintext fallback', async t => {
  const { service, tokenFile, storage, credentialStore } = fixture(t);
  writePrivateJsonAtomic(tokenFile, login('alice@example.test'));
  storage.isAsyncEncryptionAvailable = async () => false;
  assert.deepEqual(await service.addAccount(), { ok: false, errorCode: 'credentialStorageUnavailable' });
  assert.equal(fs.existsSync(credentialStore.filePath), false);
});

test('a saved login that cannot be decrypted stays listed, cannot be switched to and can be removed or replaced', async t => {
  const { service, storage, deps, add, tokenFile } = quotaFixture(t);
  const a = await add('a@example.test');
  const b = await add('b@example.test');
  const decrypt = storage.decryptStringAsync;
  storage.decryptStringAsync = async () => { throw new Error('locked'); };
  assert.deepEqual((await service.state()).accounts.map(row => row.id), [a, b]);
  const rows = await service.readQuota(deps, true);
  assert.deepEqual(rows.map(row => [row.accountEmail, row.windows.length]), [['b@example.test', 1], ['a@example.test', 0]]);
  assert.deepEqual(await service.switchTo(a), { ok: false, errorCode: 'credentialStorageUnavailable' });
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile)), login('b@example.test'));
  assert.deepEqual((await service.remove(a)).accounts.map(row => row.id), [b]);
  assert.equal(await add('b@example.test'), b);
  storage.decryptStringAsync = decrypt;
  assert.equal(await add('a@example.test'), a);
  assert.ok((await service.switchTo(b)).ok);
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
  const { service, tokenFile, credentialStore } = fixture(t, {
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

test('neither a switch nor a re-login touches the live login before the saved copy is written', async t => {
  let next = login('b@example.test');
  const { service, tokenFile, credentialStore } = fixture(t, { login: async () => parseCliCredential(JSON.stringify(next)) });
  const live = login('a@example.test', 'old');
  writePrivateJsonAtomic(tokenFile, live);
  const b = (await service.addAccount()).accounts[0].id;
  next = login('a@example.test', 'renewed');
  t.mock.method(credentialStore, 'writeDocument', () => { throw new Error('read only'); });
  const failed = { ok: false, errorCode: 'credentialStorageUnavailable' };
  assert.deepEqual(await service.switchTo(b), failed);
  assert.deepEqual(await service.addAccount(), failed);
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile)), live);
});

test('a write that the CLI would not read back is reported', async t => {
  const contents = JSON.stringify(login('alice@example.test', 'old'));
  const next = login('alice@example.test', 'new');
  next.token.refresh_token = 'new-grant';
  const { service } = fixture(t, {
    env: {}, platform: 'darwin', keyring: { read: () => contents, write() {} },
    login: async () => parseCliCredential(JSON.stringify(next))
  });
  assert.deepEqual(await service.addAccount(), { ok: false, errorCode: 'cliLoginChanged' });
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

test('cancelling during async encryption never publishes a late login', async t => {
  const { service, storage, tokenFile, credentialStore } = fixture(t);
  writePrivateJsonAtomic(tokenFile, login('alice@example.test'));
  const started = Promise.withResolvers();
  const pending = Promise.withResolvers();
  storage.encryptStringAsync = () => { started.resolve(); return pending.promise; };
  const adding = service.addAccount();
  await started.promise;
  service.cancelLogin();
  pending.resolve(Buffer.from('late'));
  assert.deepEqual(await adding, { ok: false, errorCode: 'cancelled' });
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

function quotaFixture(t, onUsage = () => {}, options = {}) {
  const { service, tokenFile, restart, storage, credentialStore } = fixture(t, options);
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
  return { service, tokenFile, homes, deps, add, restart, storage, credentialStore };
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

test('an isolated renewal is saved once and never over a newer saved copy', async t => {
  for (const replaced of [false, true]) {
    const rotated = login('b@example.test', 'renewed');
    rotated.token.refresh_token = 'rotated-grant';
    let during = () => {};
    const { service, tokenFile, deps, add, credentialStore, storage } = quotaFixture(t, (email, file) => {
      if (!email.startsWith('b')) return;
      writePrivateJsonAtomic(file, rotated);
      during();
    });
    const b = await add('b@example.test');
    await add('a@example.test');
    const newer = login('b@example.test', 'newer');
    const encrypted = (await storage.encryptStringAsync(JSON.stringify(newer))).toString('base64');
    if (replaced) during = () => {
      const document = credentialStore.readDocument();
      document.credentials.providers.antigravity.cliAccounts[0].encrypted = encrypted;
      credentialStore.writeDocument(document);
    };
    const [, row] = await service.readQuota(deps, true);
    assert.equal(row.windows[0].remainingFraction, 0.8);
    assert.ok((await service.switchTo(b)).ok);
    assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile)), replaced ? newer : rotated);
  }
});

test('a renewal that cannot be saved still returns the quota', async t => {
  const { service, deps, add, credentialStore } = quotaFixture(t, (email, file) => {
    if (email.startsWith('b')) writePrivateJsonAtomic(file, login(email, 'renewed'));
  });
  await add('b@example.test');
  await add('a@example.test');
  const write = t.mock.method(credentialStore, 'writeDocument', () => { throw new Error('read only'); });
  const [, row] = await service.readQuota(deps, true);
  assert.equal(row.windows[0].remainingFraction, 0.8);
  assert.equal(write.mock.callCount(), 1);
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

test('cancelling quota removes the temporary home at once and leaves the saved login usable', async t => {
  const controller = new AbortController();
  const started = Promise.withResolvers();
  const { service, tokenFile, deps, add, homes } = quotaFixture(t, (email, file, answer) => {
    if (!email.startsWith('b')) return false;
    writePrivateJsonAtomic(file, login(email, 'renewed'));
    started.resolve(answer);
    return true;
  });
  const b = await add('b@example.test');
  writePrivateJsonAtomic(tokenFile, login('a@example.test'));
  const pending = service.readQuota({ ...deps, signal: controller.signal }, true);
  const finish = await started.promise;
  controller.abort();
  assert.ok([...homes].every(home => !fs.existsSync(home)));
  finish();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.ok((await service.switchTo(b)).ok);
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile)), login('b@example.test'));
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

test('unknown identity defers saved CLI checks until the live store confirms logout', async t => {
  const { service, tokenFile, deps, add, homes } = quotaFixture(t);
  await add('b@example.test');
  writePrivateJsonAtomic(tokenFile, { auth_method: 'unsupported' });
  await assert.rejects(service.readQuota(deps, true));
  fs.unlinkSync(tokenFile);
  fs.mkdirSync(tokenFile);
  await assert.rejects(service.readQuota(deps, true));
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

test('switching stops the running live commands and waits for both to exit before writing', async t => {
  const { service, tokenFile, deps, add } = quotaFixture(t);
  const b = await add('b@example.test');
  const a = login('a@example.test');
  writePrivateJsonAtomic(tokenFile, a);
  const running = Promise.withResolvers();
  const exits = [];
  const execFile = deps.execFile;
  deps.execFile = (command, args, options, callback) => {
    if (options.env.HOME !== deps.env.HOME || !['usage', 'login'].includes(args[0])) return execFile(command, args, options, callback);
    if (args[0] === 'login') running.resolve();
    return { kill: () => exits.push(() => callback(new Error('killed'))) };
  };
  const quota = assert.rejects(service.readQuota(deps), { name: 'AbortError' });
  await running.promise;
  const switching = service.switchTo(b);
  for (let i = 0; i < 2; i++) {
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile)), a);
    assert.equal(exits.length, 2);
    exits[i]();
  }
  await quota;
  assert.ok((await switching).ok);
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile)), login('b@example.test'));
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

test('Limits marks only the local CLI identity and switches only saved targets in grouped rows', () => {
  const cli = { activeAccountKey: 'a', accounts: [{ id: 'local-b', accountKey: 'b' }] };
  const owner = require('../../src/electron/renderer/providers/antigravity/windows')({ antigravityAccounts: { state: () => cli } });
  const options = key => owner.accountControlOptions({ accountKey: key }, { accountRow: true });
  assert.equal(options('a').active, true);
  assert.equal(options('b').switchAccount.id, 'local-b');
  assert.equal(options('remote').switchAccount, undefined);
  assert.equal(owner.accountControlOptions({ accountKey: 'a' }, {}), null);
});

function cliIpc(service, runtime = {}, getQuotaSource = () => 'cli', getLinkedAccounts = () => []) {
  const { registerCliAccounts } = require('../../src/electron/providers/antigravity/cliIpc');
  const { runLimitInvalidation } = require('../../src/electron/deviceRuntimeCoordinator');
  const handlers = new Map();
  const sender = { mainFrame: {} };
  const event = { sender, senderFrame: sender.mainFrame };
  const win = { webContents: sender, isDestroyed: () => false };
  registerCliAccounts({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    getWindow: () => win, getService: () => service, getQuotaSource, getLinkedAccounts,
    queueLimitInvalidation: (...args) => runLimitInvalidation({ clearLimits() {}, refreshLimits() {}, ...runtime }, ...args)
  });
  const invoke = async (name, ...args) => handlers.get('antigravity:' + name)(event, ...args);
  return { handlers, event, win, invoke };
}

test('only the main window top frame can access any CLI account handler', async () => {
  const { handlers, event, win, invoke } = cliIpc({ state: async () => 'allowed' });
  assert.equal(await invoke('cliAccounts'), 'allowed');
  const dashboard = { mainFrame: {} };
  assert.equal(handlers.size, 5);
  for (const handler of handlers.values()) {
    for (const denied of [{ sender: dashboard, senderFrame: dashboard.mainFrame },
      { ...event, senderFrame: {} }, { ...event, senderFrame: null }]) {
      await assert.rejects(async () => handler(denied), /requires the main window/);
    }
  }
  win.isDestroyed = () => true;
  await assert.rejects(invoke('cliAccounts'), /requires the main window/);
});

test('CLI account IPC checks the current Add and shared Remove source in main', async t => {
  const { service, add, tokenFile } = quotaFixture(t);
  const shared = await add('shared@example.test');
  const standalone = await add('standalone@example.test');
  writePrivateJsonAtomic(tokenFile, login('new@example.test'));
  let mode = 'cli';
  const { invoke } = cliIpc(service, {}, () => mode, () => [{ accountEmail: 'shared@example.test', enabled: false }]);
  for (mode of ['auto', 'oauth']) {
    assert.equal((await invoke('addCliAccount')).ok, false);
    assert.equal((await invoke('removeCliAccount', shared)).ok, false);
    assert.deepEqual((await invoke('cliAccounts')).accounts.map(row => row.id), [shared, standalone]);
  }
  assert.ok((await invoke('removeCliAccount', standalone)).ok);
  assert.equal((await invoke('switchCliAccount', shared)).activeId, shared);
  mode = 'cli';
  assert.ok((await invoke('removeCliAccount', shared)).ok);
  assert.ok((await invoke('addCliAccount')).ok);
});

test('account changes refresh Limits even after an error, but never interrupt linked-account refreshes', async t => {
  const { service, credentialStore, add } = quotaFixture(t);
  const b = await add('b@example.test');
  const a = await add('a@example.test');
  let refreshes = 0;
  let mode = 'cli';
  const { invoke } = cliIpc(service, { refreshLimits: async () => { refreshes++; } }, () => mode, () => [{ accountEmail: 'linked@example.test' }]);
  assert.ok((await invoke('switchCliAccount', b)).ok);
  assert.equal(refreshes, 1);
  const write = t.mock.method(credentialStore, 'writeDocument', () => { throw new Error('read only'); });
  assert.equal((await invoke('switchCliAccount', a)).ok, false);
  assert.equal((await invoke('removeCliAccount', a)).ok, false);
  assert.equal((await invoke('addCliAccount')).ok, false);
  assert.equal(refreshes, 4);
  write.mock.restore();
  for (mode of ['auto', 'oauth']) assert.ok((await invoke('switchCliAccount', mode === 'auto' ? a : b)).ok);
  assert.equal(refreshes, 4);
});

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
