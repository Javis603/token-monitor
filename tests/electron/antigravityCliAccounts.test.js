'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { writePrivateJsonAtomic } = require('../../src/shared/credentialStore');
const { createAntigravityCliAccountService } = require('../../src/electron/providers/antigravity/cliAccountService');
const { createCliHomes } = require('../../src/electron/providers/antigravity/cliHomes');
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
  const homes = createCliHomes(path.join(root, 'widget', 'managed-antigravity-homes'));
  const loginStore = createCliCredentialStore({ home: root, env: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true' }, ...options });
  const restart = () => createAntigravityCliAccountService({ homes, readEmail: options.readEmail, loginStore,
    login: options.login ? (...args) => options.login(...args, homes) : async () => {
      const credential = parseCliCredential((await loginStore.read()).contents);
      if (!credential) throw credentialError('cliNoLogin');
      return credential;
    } });
  return { tokenFile, homes, savedToken: email => path.join(homes.homeFor(email), '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), service: restart(), restart };
}

test('saves CLI accounts, restores a selected login, and preserves the departing login', async (t) => {
  const { service, restart, tokenFile, homes, savedToken } = fixture(t);
  const first = login('alice@example.test');
  const second = login('bob@example.test');

  writePrivateJsonAtomic(tokenFile, first);
  const savedFirst = await service.addAccount();
  assert.equal(savedFirst.ok, true);
  assert.equal(savedFirst.accounts[0].accountEmail, first.id_token_email);
  assert.equal(savedFirst.activeId, savedFirst.accounts[0].id);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(savedToken(first.id_token_email)).mode & 0o777, 0o600);
    assert.equal(fs.statSync(homes.homeFor(first.id_token_email)).mode & 0o777, 0o700);
  }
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
  assert.deepEqual((await restart().state()).accounts, savedSecond.accounts);

  const removed = await service.remove(savedSecond.activeId);
  assert.equal(removed.removedAccountKey, removed.activeAccountKey);
  assert.deepEqual(removed.accounts.map(row => row.accountEmail), [first.id_token_email]);
  assert.equal(fs.existsSync(homes.homeFor(second.id_token_email)), false);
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
  const { service, homes } = fixture(t, {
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
  assert.deepEqual(homes.list(), []);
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

// A stand-in for the spawned `agy login`.
function agyCommand(t) {
  const { EventEmitter } = require('node:events');
  const { PassThrough } = require('node:stream');
  const { loginWithAgy } = require('../../src/electron/providers/antigravity/cliLogin');
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-agy-command-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  fs.writeFileSync(path.join(bin, process.platform === 'win32' ? 'agy.exe' : 'agy'), '');
  return (run, options) => (signal, onUrl, homes) => loginWithAgy(signal, {
    homes, onUrl, env: { PATH: bin, GEMINI_HOME: 'live', AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'false' }, ...options,
    spawnCli(command, args, { cwd, env }) {
      assert.equal(path.dirname(command), bin);
      assert.deepEqual(args, ['login']);
      assert.equal(cwd, env.HOME);
      assert.equal(cwd, env.USERPROFILE);
      assert.equal(env.GEMINI_HOME, undefined);
      assert.equal(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, 'true');
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), kill() { queueMicrotask(() => child.emit('exit', null)); } });
      run(child, cwd);
      return child;
    }
  });
}

test('browser login isolates the agy home, saves the new account and leaves the live account untouched', async t => {
  const { accountKey } = require('../../src/shared/providers/antigravity/oauth');
  let pendingHome;
  const { service, tokenFile, homes } = fixture(t, {
    login: agyCommand(t)((child, home) => {
      pendingHome = home;
      const file = path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
      writePrivateJsonAtomic(file, login('legacy@example.test'));
      writePrivateJsonAtomic(file + '-unified', login('bob@example.test'));
      fs.writeFileSync(file + '-unified-session', '');
      queueMicrotask(() => child.emit('exit', 0));
    })
  });
  const a = login('alice@example.test');
  writePrivateJsonAtomic(tokenFile, a);
  const result = await service.addAccount();
  assert.equal(result.ok, true);
  assert.equal(fs.existsSync(pendingHome), false);
  assert.deepEqual(fs.readdirSync(path.dirname(pendingHome)), [path.basename(homes.homeFor('bob@example.test'))]);
  assert.equal(result.activeAccountKey, accountKey(a.id_token_email));
  assert.deepEqual(result.accounts.map(row => row.accountEmail), ['bob@example.test']);
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile, 'utf8')), a);
  assert.doesNotMatch(JSON.stringify(result), /fixture-access|fixture-refresh/);
  const switched = await service.switchTo(result.accounts[0].id);
  assert.equal(switched.activeEmail, 'bob@example.test');
  assert.equal(switched.accounts.length, 2);
  assert.equal((await service.switchTo(result.activeId)).activeEmail, a.id_token_email);
});

test('agy cancellation, timeout and unsuccessful exit remove the pending home at once', async t => {
  for (const errorCode of ['cancelled', 'TIMEOUT', 'loginFailed']) {
    let home;
    let exit;
    const started = Promise.withResolvers();
    const { service, homes } = fixture(t, {
      login: agyCommand(t)((child, cwd) => {
        home = cwd;
        child.kill = () => { exit = () => child.emit('exit', null); started.resolve(); };
        if (errorCode === 'cancelled') queueMicrotask(() => service.cancelLogin());
        if (errorCode === 'loginFailed') queueMicrotask(() => child.emit('exit', 1));
      }, { timeoutMs: 100 })
    });
    const pending = service.addAccount();
    if (errorCode !== 'loginFailed') {
      await started.promise;
      assert.equal(fs.existsSync(home), false, 'removed before the process exits');
      exit();
    }
    assert.deepEqual(await pending, { ok: false, errorCode });
    assert.equal(fs.existsSync(home), false);
    assert.deepEqual(homes.list(), []);
  }
});

test('sign-in reports only the Google address agy prints, and does not wait for a browser holding the pipe', async t => {
  const { isAllowedAntigravityLoginUrl } = require('../../src/electron/providers/antigravity/cliLogin');
  const url = 'https://accounts.google.com/o/oauth2/auth?client_id=fixture&redirect_uri=http%3A%2F%2Flocalhost%3A1%2Fauth%2Fcallback';
  for (const other of ['http://accounts.google.com/o/oauth2/auth', 'https://accounts.google.com.example.test/o/oauth2/auth',
    'https://user@accounts.google.com/o/oauth2/auth', 'https://accounts.google.com:8443/o/oauth2/auth', 'https://accounts.google.com/Logout', 'nonsense', null]) {
    assert.equal(isAllowedAntigravityLoginUrl(other), false, String(other));
  }
  assert.equal(isAllowedAntigravityLoginUrl(url), true);
  const urls = [];
  const { service } = fixture(t, {
    login: agyCommand(t)((child, home) => {
      child.stdout.write('See https://example.test/help first.\n\n  ' + url.slice(0, 60));
      setImmediate(() => {
        assert.deepEqual(urls, [], 'a partial address is not usable');
        child.stdout.write(url.slice(60) + '\n\nWaiting for sign-in to complete...\n');
        child.stdout.write(url + '\n');
        setImmediate(() => {
          writePrivateJsonAtomic(path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), login('bob@example.test'));
          child.emit('exit', 0);
        });
      });
    })
  });
  assert.equal((await service.addAccount(value => urls.push(value))).ok, true);
  assert.deepEqual(urls, [url]);
});

test('startup removes only abandoned sign-ins', async t => {
  const { service, tokenFile, homes } = fixture(t);
  writePrivateJsonAtomic(tokenFile, login('alice@example.test'));
  await service.addAccount();
  const { home } = homes.createPending();
  fs.writeFileSync(path.join(home, 'fixture'), 'fixture');
  homes.removeAbandoned();
  assert.equal(fs.existsSync(home), false);
  assert.deepEqual(homes.list(), [{ email: 'alice@example.test', enabled: true }]);
});

test('startup cleanup continues past a sign-in it cannot remove', t => {
  const { homes } = fixture(t);
  const pending = [homes.createPending().home, homes.createPending().home];
  const { rmSync } = fs;
  let calls = 0;
  t.mock.method(fs, 'rmSync', (...args) => {
    if (calls++ === 0) throw Object.assign(new Error('fixture'), { code: 'EBUSY' });
    return rmSync(...args);
  });
  homes.removeAbandoned();
  assert.equal(calls, 2);
  assert.equal(pending.filter(home => fs.existsSync(home)).length, 1);
});

test('a failed save never leaves a login that cannot be listed or removed', async t => {
  const { service, tokenFile, homes } = fixture(t);
  writePrivateJsonAtomic(tokenFile, login('alice@example.test'));
  const home = homes.homeFor('alice@example.test');
  const token = path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  // The account record cannot be written, so the login must not be either.
  fs.mkdirSync(path.join(home, 'account.json'), { recursive: true });
  assert.equal((await service.addAccount()).errorCode, 'credentialStorageUnavailable');
  assert.equal(fs.existsSync(token), false);
  // The login cannot be written. The account stays listed and removable.
  fs.rmSync(home, { recursive: true });
  fs.mkdirSync(token, { recursive: true });
  assert.equal((await service.addAccount()).errorCode, 'credentialStorageUnavailable');
  const { accounts } = await service.state();
  assert.deepEqual(accounts.map(account => account.accountEmail), ['alice@example.test']);
  assert.equal((await service.remove(accounts[0].id)).ok, true);
  assert.equal(fs.existsSync(home), false);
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
  const { service, tokenFile, homes } = fixture(t, { login: async () => parseCliCredential(JSON.stringify(next)) });
  const live = login('a@example.test', 'old');
  writePrivateJsonAtomic(tokenFile, live);
  const b = (await service.addAccount()).accounts[0].id;
  next = login('a@example.test', 'renewed');
  // A file where the home belongs makes every write to it fail.
  fs.writeFileSync(homes.homeFor('a@example.test'), '');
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
  const { service, homes } = fixture(t, {
    env: {}, platform: 'darwin', keyring,
    login: async () => parseCliCredential(JSON.stringify(login('alice@example.test', 'new')))
  });
  assert.deepEqual(await service.addAccount(), { ok: false, errorCode: 'cliStoreUnavailable' });
  assert.deepEqual(homes.list(), []);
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
  assert.deepEqual(setup.homes.list(), []);
});

test('cancelling an isolated login rejects a duplicate and discards even a late success', async t => {
  const started = Promise.withResolvers();
  const { service, homes } = fixture(t, {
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
  assert.deepEqual(homes.list(), []);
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

function quotaFixture(t, onUsage = () => {}, options = {}) {
  const { service, tokenFile, savedToken, homes } = fixture(t, options);
  const home = path.resolve(tokenFile, '../../..');
  fs.writeFileSync(path.join(home, process.platform === 'win32' ? 'agy.exe' : 'agy'), '');
  const probed = new Set();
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
          probed.add(env.HOME);
          assert.equal(env.HOME, env.USERPROFILE);
          assert.equal(env.GEMINI_HOME, undefined);
          assert.equal(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, 'true');
        }
        if (args[0] === 'login') return callback(null, `Signed in as ${email} (Google OAuth).`);
        assert.deepEqual(args, ['--log-file', process.platform === 'win32' ? 'NUL' : '/dev/null', 'usage', '--json']);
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
  return { service, tokenFile, savedToken, homes, probed, deps, add };
}

test('CLI only reads the live account once, isolates saved profiles and retains renewed logins', async t => {
  const { service, tokenFile, homes, probed, deps, add } = quotaFixture(t, (email, file) => {
    if (email.startsWith('b')) writePrivateJsonAtomic(file, login(email, 'renewed'));
  });
  const b = await add('b@example.test');
  await add('a@example.test');
  const original = fs.readFileSync(tokenFile);
  const rows = await service.readQuota(deps, true);
  assert.deepEqual(rows.map(row => [row.accountEmail, row.windows[0].remainingFraction]),
    [['a@example.test', 0.3], ['b@example.test', 0.8]]);
  assert.deepEqual([...probed], [homes.homeFor('b@example.test')]);
  assert.deepEqual(fs.readFileSync(tokenFile), original);
  assert.equal((await service.readQuota(deps, false)).accountEmail, 'a@example.test');
  assert.equal(probed.size, 1);
  assert.equal((await service.switchTo(b)).ok, true);
  assert.equal(JSON.parse(fs.readFileSync(tokenFile)).token.access_token, 'renewed');
});

test('a renewal survives a cancelled quota check', async t => {
  const controller = new AbortController();
  const started = Promise.withResolvers();
  const rotated = login('b@example.test', 'renewed');
  rotated.token.refresh_token = 'rotated-grant';
  const { service, tokenFile, deps, add } = quotaFixture(t, (email, file, answer) => {
    if (!email.startsWith('b')) return false;
    writePrivateJsonAtomic(file, rotated);
    started.resolve(answer);
    return true;
  });
  const b = await add('b@example.test');
  writePrivateJsonAtomic(tokenFile, login('a@example.test'));
  const pending = service.readQuota({ ...deps, signal: controller.signal }, true);
  const finish = await started.promise;
  controller.abort();
  finish();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.ok((await service.switchTo(b)).ok);
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile)), rotated);
});

test('an account whose login was cleared or replaced stays listed, cannot be switched to and can be removed or added again', async t => {
  for (const damage of [file => fs.rmSync(file, { force: true }), file => writePrivateJsonAtomic(file, login('a@example.test'))]) {
    const { service, tokenFile, deps, add, homes } = quotaFixture(t, (email, file) => {
      if (file !== tokenFile) damage(file);
    });
    const b = await add('b@example.test');
    const a = await add('a@example.test');
    const live = fs.readFileSync(tokenFile);
    const rows = await service.readQuota(deps, true);
    assert.ok(rows[0].windows.length);
    assert.deepEqual(rows[1], { accountEmail: 'b@example.test', windows: [] });
    assert.deepEqual((await service.state()).accounts.map(row => row.id), [a, b]);
    assert.deepEqual(await service.switchTo(b), { ok: false, errorCode: 'cliSignedOut' });
    assert.deepEqual(fs.readFileSync(tokenFile), live);
    assert.deepEqual((await service.remove(b)).accounts.map(row => row.id), [a]);
    assert.equal(fs.existsSync(homes.homeFor('b@example.test')), false);
    assert.equal(await add('b@example.test'), b);
    assert.ok((await service.switchTo(a)).ok);
  }
});

test('a paused account keeps its login but is neither checked nor switched to until it resumes', async t => {
  const { service, add, deps, tokenFile, savedToken, homes, probed } = quotaFixture(t);
  const b = await add('b@example.test');
  const a = await add('a@example.test');
  const emails = async () => (await service.readQuota(deps, true)).map(row => row.accountEmail);
  const paused = await service.setEnabled(b, false);
  assert.deepEqual(paused.accounts.map(account => account.enabled), [true, false]);
  assert.deepEqual(await emails(), ['a@example.test']);
  assert.equal(probed.size, 0);
  assert.ok(fs.existsSync(savedToken('b@example.test')));
  assert.deepEqual(await service.switchTo(b), { ok: false, errorCode: 'cliAccountMissing' });
  assert.equal(JSON.parse(fs.readFileSync(tokenFile, 'utf8')).id_token_email, 'a@example.test');

  assert.ok((await service.setEnabled(b, true)).ok);
  assert.deepEqual(await emails(), ['a@example.test', 'b@example.test']);

  // Saving the departing login keeps the choice. Signing in again resumes it.
  await service.setEnabled(a, false);
  assert.deepEqual(await emails(), ['a@example.test', 'b@example.test']);
  assert.ok((await service.switchTo(b)).ok);
  const enabled = () => homes.list().map(account => account.enabled);
  assert.deepEqual(enabled(), [false, true]);
  assert.deepEqual(await emails(), ['b@example.test']);
  await add('a@example.test');
  assert.deepEqual(enabled(), [true, true]);
  assert.equal((await service.setEnabled('missing', false)).errorCode, 'cliAccountMissing');
});

test('removing an account waits for its running check, so agy cannot bring the home back', async t => {
  const started = Promise.withResolvers();
  const { service, deps, add, homes } = quotaFixture(t, (email, file, answer) => {
    if (!email.startsWith('b')) return false;
    started.resolve(() => { writePrivateJsonAtomic(file, login(email, 'late')); answer(); });
    return true;
  });
  const b = await add('b@example.test');
  await add('a@example.test');
  const pending = service.readQuota(deps, true);
  const finish = await started.promise;
  const removing = service.remove(b);
  await new Promise(resolve => setImmediate(resolve));
  finish();
  await pending;
  assert.deepEqual((await removing).accounts.map(a => a.accountEmail), ['a@example.test']);
  assert.equal(fs.existsSync(homes.homeFor('b@example.test')), false);
});

test('only complete account homes are listed, and never through a link', async t => {
  const { add, homes, service } = quotaFixture(t);
  await add('a@example.test');
  const root = path.dirname(homes.homeFor('a@example.test'));
  fs.mkdirSync(homes.homeFor('incomplete@example.test'));
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-agy-elsewhere-'));
  t.after(() => fs.rmSync(elsewhere, { recursive: true, force: true }));
  writePrivateJsonAtomic(path.join(elsewhere, 'account.json'), { email: 'linked@example.test' });
  fs.symlinkSync(elsewhere, homes.homeFor('linked@example.test'), 'junction');
  fs.cpSync(homes.homeFor('a@example.test'), path.join(root, 'copy'), { recursive: true });
  assert.deepEqual(homes.list(), [{ email: 'a@example.test', enabled: true }]);
  assert.deepEqual(await service.remove('../..'), { ok: false, errorCode: 'cliAccountMissing' });
});

test('one capability check per refresh and one status per CLI login across batches', async t => {
  const { service, add, deps, tokenFile } = quotaFixture(t);
  for (let i = 0; i < 6; i++) await add('member' + i + '@example.test');
  writePrivateJsonAtomic(tokenFile, login('live@example.test'));
  const counts = {};
  const execFile = deps.execFile;
  deps.execFile = (file, args, ...rest) => {
    const cmd = args[0] === '--log-file' ? args[2] : args[0];
    counts[cmd] = (counts[cmd] || 0) + 1;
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
  const { service, tokenFile, deps, add, probed } = quotaFixture(t);
  await add('b@example.test');
  writePrivateJsonAtomic(tokenFile, { auth_method: 'unsupported' });
  await assert.rejects(service.readQuota(deps, true));
  fs.unlinkSync(tokenFile);
  fs.mkdirSync(tokenFile);
  await assert.rejects(service.readQuota(deps, true));
  assert.equal(probed.size, 0);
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
  const { service, deps, add, probed, tokenFile } = quotaFixture(t);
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
  probed.clear();
  // agy understands this live login, but the desktop credential adapter cannot parse it.
  writePrivateJsonAtomic(tokenFile, { id_token_email: 'a@example.test', auth_method: 'unsupported' });
  anonymous = true;
  const rows = await refresh();
  assert.equal(probed.size, 0);
  assert.deepEqual(rows, [['', 'ok', 30], ['a@example.test', 'unavailable', 30], ['b@example.test', 'unavailable', 80]]);
  anonymous = false;
  assert.deepEqual(await refresh(), identified);
  assert.equal(probed.size, 1);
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
    const cmd = args[0] === '--log-file' ? args[2] : args[0];
    if (options.env.HOME !== deps.env.HOME || !['usage', 'login'].includes(cmd)) return execFile(command, args, options, callback);
    if (cmd === 'login') running.resolve();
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

test('Limits marks only the local CLI identity and switches only to saved accounts not in use', () => {
  const cli = { activeAccountKey: 'a', accounts: [
    { id: 'local-b', accountKey: 'b', enabled: true }, { id: 'local-c', accountKey: 'c', enabled: false }
  ] };
  const owner = require('../../src/electron/renderer/providers/antigravity/windows')({ antigravityAccounts: {
    matchesActive: provider => provider.accountKey === cli.activeAccountKey,
    switchTarget: provider => cli.accounts.find(account => account.enabled && account.accountKey === provider.accountKey)
  } });
  const options = (key, grouped = true) => owner.accountControlOptions({ accountKey: key }, owner.rowPolicy({}, '', { grouped }).options);
  assert.equal(options('a').active, true);
  assert.equal(options('b').switchAccount.id, 'local-b');
  assert.equal(options('c').switchAccount, undefined);
  assert.equal(options('remote').switchAccount, undefined);
  cli.accounts.push({ id: 'local-a', accountKey: 'a', enabled: true });
  assert.deepEqual([options('a', false).active, options('a', false).switchAccount], [false, null]);
  assert.equal(options('b', false).switchAccount.id, 'local-b');
  assert.equal(owner.accountControlOptions({ accountKey: 'a' }, {}), null, 'a group header has no control');
});

function cliIpc(service, runtime = {}, getQuotaSource = () => 'cli', getLinkedAccounts = () => []) {
  const { registerCliAccounts } = require('../../src/electron/providers/antigravity/cliIpc');
  const { createCliAccounts } = require('../../src/electron/providers/antigravity/cliAccounts');
  const { runLimitInvalidation } = require('../../src/electron/deviceRuntimeCoordinator');
  const handlers = new Map();
  const sent = [];
  const changes = [];
  const sender = { mainFrame: {}, isDestroyed: () => false, send: (...args) => sent.push(args) };
  const event = { sender, senderFrame: sender.mainFrame };
  const win = { webContents: sender, isDestroyed: () => false };
  const accounts = createCliAccounts({
    getService: () => service, getQuotaSource, getLinkedAccounts,
    onChange: state => changes.push(state),
    queueLimitInvalidation: (...args) => runLimitInvalidation({ clearLimits() {}, refreshLimits() {}, ...runtime }, ...args)
  });
  registerCliAccounts({ ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) }, getWindow: () => win, accounts });
  const invoke = async (name, ...args) => handlers.get('antigravity:' + name)(event, ...args);
  return { handlers, event, win, invoke, sent, accounts, changes };
}

test('only the main window top frame can access any CLI account handler', async () => {
  const { handlers, event, win, invoke } = cliIpc({ state: async () => ({ ok: false }) });
  assert.deepEqual(await invoke('cliAccounts'), { ok: false });
  const dashboard = { mainFrame: {} };
  assert.equal(handlers.size, 6);
  for (const handler of handlers.values()) {
    for (const denied of [{ sender: dashboard, senderFrame: dashboard.mainFrame },
      { ...event, senderFrame: {} }, { ...event, senderFrame: null }]) {
      await assert.rejects(async () => handler(denied), /requires the main window/);
    }
  }
  win.isDestroyed = () => true;
  await assert.rejects(invoke('cliAccounts'), /requires the main window/);
});

test('the sign-in address reaches only the window that asked for it', async () => {
  const { invoke, sent, event } = cliIpc({ addAccount: async onUrl => { onUrl('first'); event.sender.isDestroyed = () => true; onUrl('late'); return { ok: true, accounts: [] }; } });
  assert.equal((await invoke('addCliAccount')).ok, true);
  assert.deepEqual(sent, [['antigravity:cliLoginUrl', 'first']]);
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
    assert.equal((await invoke('setCliAccountEnabled', shared, false)).ok, false);
    assert.deepEqual((await invoke('cliAccounts')).accounts.map(row => row.id), [shared, standalone]);
  }
  assert.ok((await invoke('removeCliAccount', standalone)).ok);
  assert.equal((await invoke('switchCliAccount', shared)).activeId, shared);
  mode = 'cli';
  assert.ok((await invoke('removeCliAccount', shared)).ok);
  assert.ok((await invoke('addCliAccount')).ok);
});

test('account changes refresh Limits even after an error, but never interrupt linked-account refreshes', async t => {
  const { service, homes, add } = quotaFixture(t);
  const b = await add('b@example.test');
  const a = await add('a@example.test');
  let refreshes = 0;
  let mode = 'cli';
  const { invoke } = cliIpc(service, { refreshLimits: async () => { refreshes++; } }, () => mode, () => [{ accountEmail: 'linked@example.test' }]);
  assert.ok((await invoke('switchCliAccount', b)).ok);
  assert.equal(refreshes, 1);
  const writes = ['save', 'remove'].map(name => t.mock.method(homes, name, () => { throw credentialError('credentialStorageUnavailable'); }));
  assert.equal((await invoke('switchCliAccount', a)).ok, false);
  assert.equal((await invoke('removeCliAccount', a)).ok, false);
  assert.equal((await invoke('addCliAccount')).ok, false);
  assert.equal(refreshes, 4);
  for (const write of writes) write.mock.restore();
  for (mode of ['auto', 'oauth']) assert.ok((await invoke('switchCliAccount', mode === 'auto' ? a : b)).ok);
  assert.equal(refreshes, 4);
});

test('a switch from the tray or a dock updates every surface, even when it starts from an unsaved login', async t => {
  const { service, tokenFile, add } = quotaFixture(t);
  const b = await add('b@example.test');
  const c = await add('c@example.test');
  await service.setEnabled(c, false);
  writePrivateJsonAtomic(tokenFile, login('a@example.test'));
  let refreshes = 0;
  const { accounts, changes } = cliIpc(service, { refreshLimits: async () => { refreshes++; } });
  assert.deepEqual(accounts.choices(), []);
  await accounts.state(true);
  const emails = () => accounts.choices().map(account => account.email).sort();
  // The paused account is left out, the unsaved login in use is listed.
  assert.deepEqual(emails(), ['a@example.test', 'b@example.test']);
  assert.ok((await accounts.switchTo(b)).ok);
  assert.equal(refreshes, 1);
  assert.deepEqual(emails(), ['a@example.test', 'b@example.test']);
  assert.deepEqual(changes.map(state => state.activeEmail), ['a@example.test', 'b@example.test']);
  assert.equal(accounts.current().activeId, b);
  await accounts.state(true);
  assert.equal(changes.length, 2, 'an unchanged login repaints nothing');
  assert.equal((await accounts.switchTo(c)).errorCode, 'cliAccountMissing');
  assert.equal(accounts.current().activeId, b);
  assert.doesNotMatch(JSON.stringify([changes, accounts.choices()]), /token/i);
});

test('a login read that a switch overtook never restores the old account', async () => {
  const saved = ['a', 'b'].map(id => ({ id, accountKey: id, accountEmail: `${id}@example.test`, source: 'saved-cli', enabled: true }));
  const live = id => ({ ok: true, accounts: saved, activeId: id, activeEmail: `${id}@example.test`, activeAccountKey: id });
  const read = Promise.withResolvers();
  const { accounts } = cliIpc({ state: () => read.promise, switchTo: async id => live(id) });
  const stale = accounts.state(true);
  await accounts.switchTo('b');
  read.resolve(live('a'));
  await stale;
  assert.equal(accounts.current().activeId, 'b');
});

test('the newest login read wins even when an older one finishes last', async () => {
  const state = id => ({ ok: true, activeId: id, activeEmail: `${id}@example.test`, activeAccountKey: id,
    accounts: [{ id: 'a', accountKey: 'a', accountEmail: 'a@example.test', source: 'saved-cli', enabled: true }] });
  const reads = [];
  const { accounts, changes } = cliIpc({ state: () => { const read = Promise.withResolvers(); reads.push(read); return read.promise; } });
  const [older, newer] = [accounts.state(true), accounts.state(true)];
  reads[1].resolve(state('b'));
  await newer;
  reads[0].resolve(state('a'));
  await older;
  assert.equal(accounts.current().activeId, 'b');
  assert.deepEqual(changes.map(change => change.activeId), ['b']);
});

test('removing the last saved account clears the login other surfaces mark, not the main window result', async t => {
  const { service, tokenFile, add } = quotaFixture(t);
  const a = await add('a@example.test');
  const { accounts, changes } = cliIpc(service);
  await accounts.state(true);
  assert.equal(accounts.current().activeEmail, 'a@example.test');
  assert.equal((await accounts.remove(a)).activeEmail, 'a@example.test');
  assert.equal(accounts.current().activeAccountKey, null);
  assert.deepEqual(accounts.choices(), []);
  writePrivateJsonAtomic(tokenFile, login('b@example.test'));
  await accounts.state(true);
  assert.equal(accounts.current().activeAccountKey, null);
  assert.equal(changes.length, 2);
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

test('pausing hides only that account in Limits and never the login in use', async t => {
  const { createLimitsRuntime } = require('../../src/shared/limits/runtime');
  const { service, deps, add } = quotaFixture(t);
  const b = await add('b@example.test');
  const a = await add('a@example.test');
  const runtime = createLimitsRuntime({ limitProviders: ['antigravity'], antigravityQuotaSource: 'cli' }, {
    ...deps, autoStart: false, autoRetry: false, antigravityCliQuota: service.readQuota
  });
  t.after(() => runtime.stop());
  const refresh = () => runtime.refresh({ provider: 'antigravity' }, 'credential-change');
  const rows = () => runtime.getSnapshot().providers.map(row => row.accountEmail).sort();
  await refresh();
  assert.deepEqual(rows(), ['a@example.test', 'b@example.test']);
  const { invoke } = cliIpc(service, { clearLimits: runtime.clear, refreshLimits: async () => {} });
  assert.ok((await invoke('setCliAccountEnabled', b, false)).ok);
  assert.deepEqual(rows(), ['a@example.test']);
  assert.ok((await invoke('setCliAccountEnabled', a, false)).ok);
  assert.deepEqual(rows(), ['a@example.test']);
  await refresh();
  assert.deepEqual(rows(), ['a@example.test']);
  assert.ok((await invoke('setCliAccountEnabled', b, true)).ok);
  await refresh();
  assert.deepEqual(rows(), ['a@example.test', 'b@example.test']);
});

test('switching away from a paused account hides its quota even if the next check fails', async t => {
  const { createLimitsRuntime } = require('../../src/shared/limits/runtime');
  const { service, deps, add } = quotaFixture(t);
  const b = await add('b@example.test');
  const a = await add('a@example.test');
  let offline = false;
  const runtime = createLimitsRuntime({ limitProviders: ['antigravity'], antigravityQuotaSource: 'cli' }, {
    ...deps, autoStart: false, autoRetry: false,
    antigravityCliQuota: (...args) => offline ? null : service.readQuota(...args)
  });
  t.after(() => runtime.stop());
  const refresh = () => runtime.refresh({ provider: 'antigravity' }, 'credential-change');
  const rows = () => runtime.getSnapshot().providers.map(row => row.accountEmail).sort();
  await refresh();
  const { invoke } = cliIpc(service, { clearLimits: runtime.clear, refreshLimits: async () => {} });
  await invoke('setCliAccountEnabled', a, false);
  offline = true;
  assert.ok((await invoke('switchCliAccount', b)).ok);
  await refresh();
  assert.deepEqual(rows(), ['b@example.test']);
});

test('pausing or removing a CLI account keeps the quota another source reported for it', async t => {
  const { createLimitsRuntime } = require('../../src/shared/limits/runtime');
  const { service, add } = quotaFixture(t);
  const b = await add('b@example.test');
  await add('a@example.test');
  const runtime = createLimitsRuntime({ limitProviders: ['antigravity'], antigravityQuotaSource: 'auto' }, {
    autoStart: false, autoRetry: false, antigravityCliQuota: async () => null,
    antigravityProbe: async () => ({ accountEmail: 'b@example.test', windows: [{ kind: 'weekly', usedPercent: 20 }] })
  });
  t.after(() => runtime.stop());
  await runtime.refresh({ provider: 'antigravity' }, 'manual');
  const rows = () => runtime.getSnapshot().providers.map(row => [row.accountEmail, row.source]);
  assert.deepEqual(rows(), [['b@example.test', 'rpc']]);
  const { invoke } = cliIpc(service, { clearLimits: runtime.clear, refreshLimits: async () => {} }, () => 'auto');
  assert.ok((await invoke('setCliAccountEnabled', b, false)).ok);
  assert.deepEqual(rows(), [['b@example.test', 'rpc']]);
  assert.ok((await invoke('removeCliAccount', b)).ok);
  assert.deepEqual(rows(), [['b@example.test', 'rpc']]);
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

test('desktop CLI quota backs off after repeated failures and retries after ten minutes', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const { service, deps: fixtureDeps, tokenFile } = quotaFixture(t);
  const deps = { ...fixtureDeps, providerRuntimeState: new Map() };
  let launches = 0;
  const broken = { ...deps, execFile(_command, _args, _options, callback) {
    launches++;
    queueMicrotask(() => callback(new Error('signed out')));
    return { kill() {} };
  } };
  for (let i = 0; i < 2; i++) await assert.rejects(service.readQuota(broken, true), /signed out/);
  t.mock.timers.tick(599999);
  await assert.rejects(service.readQuota(broken, true), /signed out/);
  assert.equal(launches, 2);
  t.mock.timers.tick(1);
  writePrivateJsonAtomic(tokenFile, login('a@example.test'));
  assert.equal((await service.readQuota(deps, true)).accountEmail, 'a@example.test');
  await assert.rejects(service.readQuota(broken), /signed out/);
  assert.equal((await service.readQuota(deps)).accountEmail, 'a@example.test');
});

test('a failing live login backs off without delaying saved accounts', async t => {
  const { service, deps: fixtureDeps, tokenFile, add } = quotaFixture(t);
  const deps = { ...fixtureDeps, providerRuntimeState: new Map() };
  await add('b@example.test');
  writePrivateJsonAtomic(tokenFile, login('a@example.test'));
  let liveChecks = 0;
  deps.execFile = (command, args, options, callback) => {
    if (options.env.HOME !== deps.env.HOME || !args.includes('usage')) return fixtureDeps.execFile(command, args, options, callback);
    liveChecks++;
    queueMicrotask(() => callback(new Error('live login failed')));
    return { kill() {} };
  };
  for (let i = 0; i < 5; i++) {
    const [live, saved] = await service.readQuota(deps, true);
    assert.deepEqual(live, { accountEmail: 'a@example.test', windows: [] });
    assert.equal(saved.accountEmail, 'b@example.test');
    assert.equal(saved.windows[0].remainingFraction, 0.8);
  }
  assert.equal(liveChecks, 2);
});

test('a confirmed logout refreshes saved accounts even while the live CLI backs off', async t => {
  const { service, deps: fixtureDeps, tokenFile, add } = quotaFixture(t);
  const deps = { ...fixtureDeps, providerRuntimeState: new Map() };
  await add('b@example.test');
  writePrivateJsonAtomic(tokenFile, { auth_method: 'unsupported' });
  for (let i = 0; i < 3; i++) await assert.rejects(service.readQuota(deps, true), /unsupported login/);
  fs.unlinkSync(tokenFile);
  const [row] = await service.readQuota(deps, true);
  assert.equal(row.accountEmail, 'b@example.test');
  assert.equal(row.windows[0].remainingFraction, 0.8);
});

test('a live check stopped by an account change does not count toward the cooldown', async t => {
  const { service, deps: fixtureDeps, tokenFile, add } = quotaFixture(t);
  const deps = { ...fixtureDeps, providerRuntimeState: new Map() };
  const b = await add('b@example.test');
  const a = await add('a@example.test');
  for (const target of [b, a, b]) {
    const running = Promise.withResolvers();
    const hanging = { ...deps, execFile(command, args, options, callback) {
      if (!args.includes('usage')) return fixtureDeps.execFile(command, args, options, callback);
      running.resolve();
      return { kill: () => queueMicrotask(() => callback(new Error('killed'))) };
    } };
    const quota = assert.rejects(service.readQuota(hanging), { name: 'AbortError' });
    await Promise.race([running.promise, quota]);
    assert.ok((await service.switchTo(target)).ok);
    await quota;
  }
  assert.equal(JSON.parse(fs.readFileSync(tokenFile, 'utf8')).id_token_email, 'b@example.test');
  assert.equal((await service.readQuota(deps)).accountEmail, 'b@example.test');
});

test('external live login switch clears the CLI cooldown without exposing raw credentials', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const { service, deps: fixtureDeps, tokenFile, add } = quotaFixture(t);
  const providerRuntimeState = new Map();
  const deps = { ...fixtureDeps, providerRuntimeState };
  await add('a@example.test');
  await add('b@example.test');
  writePrivateJsonAtomic(tokenFile, login('a@example.test'));
  let liveUsageCalls = 0;
  deps.execFile = (command, args, options, callback) => {
    const email = JSON.parse(fs.readFileSync(path.join(options.env.HOME, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'utf8')).id_token_email;
    if (args.includes('usage') && options.env.HOME === deps.env.HOME) liveUsageCalls++;
    if (args.includes('usage') && email === 'a@example.test') {
      queueMicrotask(() => callback(new Error('auth failed for A')));
      return { kill() {} };
    }
    return fixtureDeps.execFile(command, args, options, callback);
  };
  for (let i = 0; i < 2; i++) {
    const [live, saved] = await service.readQuota(deps, true);
    assert.deepEqual(live, { accountEmail: 'a@example.test', windows: [] });
    assert.equal(saved.accountEmail, 'b@example.test');
    assert.equal(saved.windows[0].remainingFraction, 0.8);
  }
  assert.equal(liveUsageCalls, 2);
  const serializedState = JSON.stringify([...providerRuntimeState.entries()]);
  assert.match(serializedState, /sha256:/);
  assert.doesNotMatch(serializedState, /a@example\.test|fixture-access|fixture-refresh/);

  t.mock.timers.tick(60_000);
  writePrivateJsonAtomic(tokenFile, login('b@example.test'));
  const [liveAfter, savedAfter] = await service.readQuota(deps, true);
  assert.equal(liveUsageCalls, 3);
  assert.equal(liveAfter.accountEmail, 'b@example.test');
  assert.equal(liveAfter.windows[0].remainingFraction, 0.8);
  assert.deepEqual(savedAfter, { accountEmail: 'a@example.test', windows: [] });
});

test('external re-login with a new refresh token clears the CLI cooldown while access-token rotation keeps it', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const { service, deps: fixtureDeps, tokenFile, add } = quotaFixture(t);
  const deps = { ...fixtureDeps, providerRuntimeState: new Map() };
  await add('b@example.test');
  writePrivateJsonAtomic(tokenFile, login('a@example.test', 'access-1'));
  let liveUsageCalls = 0;
  let failing = true;
  deps.execFile = (command, args, options, callback) => {
    if (options.env.HOME === deps.env.HOME && args.includes('usage')) {
      liveUsageCalls++;
      if (failing) {
        queueMicrotask(() => callback(new Error('grant revoked')));
        return { kill() {} };
      }
    }
    return fixtureDeps.execFile(command, args, options, callback);
  };
  for (let i = 0; i < 2; i++) {
    const [live] = await service.readQuota(deps, true);
    assert.deepEqual(live, { accountEmail: 'a@example.test', windows: [] });
  }
  assert.equal(liveUsageCalls, 2);

  t.mock.timers.tick(60_000);
  writePrivateJsonAtomic(tokenFile, login('a@example.test', 'access-2'));
  const [stillCooling] = await service.readQuota(deps, true);
  assert.deepEqual(stillCooling, { accountEmail: 'a@example.test', windows: [] });
  assert.equal(liveUsageCalls, 2);

  failing = false;
  const relogin = login('a@example.test', 'access-3');
  relogin.token.refresh_token = 'fixture-refresh-new-grant';
  writePrivateJsonAtomic(tokenFile, relogin);
  const [recovered] = await service.readQuota(deps, true);
  assert.equal(recovered.accountEmail, 'a@example.test');
  assert.equal(recovered.windows[0].remainingFraction, 0.3);
  assert.equal(liveUsageCalls, 3);
});

test('confirmed logout clears the CLI cooldown before a later external sign-in', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const { service, deps: fixtureDeps, tokenFile, add } = quotaFixture(t);
  const deps = { ...fixtureDeps, providerRuntimeState: new Map() };
  await add('b@example.test');
  const credential = login('a@example.test');
  writePrivateJsonAtomic(tokenFile, credential);
  let liveUsageCalls = 0;
  let failing = true;
  deps.execFile = (command, args, options, callback) => {
    if (options.env.HOME === deps.env.HOME && args.includes('usage')) {
      liveUsageCalls++;
      if (failing) {
        queueMicrotask(() => callback(new Error('grant revoked')));
        return { kill() {} };
      }
    }
    return fixtureDeps.execFile(command, args, options, callback);
  };
  for (let i = 0; i < 2; i++) {
    const [live] = await service.readQuota(deps, true);
    assert.deepEqual(live, { accountEmail: 'a@example.test', windows: [] });
  }
  assert.equal(liveUsageCalls, 2);
  assert.equal(deps.providerRuntimeState.has('antigravity.cli-live-backoff'), true);

  fs.unlinkSync(tokenFile);
  const [onlySaved] = await service.readQuota(deps, true);
  assert.equal(onlySaved.accountEmail, 'b@example.test');
  assert.equal(onlySaved.windows[0].remainingFraction, 0.8);
  assert.equal(deps.providerRuntimeState.has('antigravity.cli-live-backoff'), false);

  t.mock.timers.tick(60_000);
  failing = false;
  writePrivateJsonAtomic(tokenFile, credential);
  const rows = await service.readQuota(deps, true);
  assert.equal(liveUsageCalls, 3);
  assert.deepEqual(rows.map(row => [row.accountEmail, row.windows[0]?.remainingFraction]),
    [['a@example.test', 0.3], ['b@example.test', 0.8]]);
});

test('intermittent credential store read failures preserve the identified login cooldown', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const { service, deps: fixtureDeps, tokenFile, add } = quotaFixture(t);
  const deps = { ...fixtureDeps, providerRuntimeState: new Map() };
  await add('b@example.test');
  writePrivateJsonAtomic(tokenFile, login('a@example.test'));
  let liveUsageCalls = 0;
  let failing = true;
  deps.execFile = (command, args, options, callback) => {
    if (options.env.HOME === deps.env.HOME && args.includes('usage')) {
      liveUsageCalls++;
      if (failing) {
        queueMicrotask(() => callback(new Error('grant revoked')));
        return { kill() {} };
      }
    }
    return fixtureDeps.execFile(command, args, options, callback);
  };
  for (let i = 0; i < 2; i++) {
    const [live] = await service.readQuota(deps, true);
    assert.deepEqual(live, { accountEmail: 'a@example.test', windows: [] });
  }
  assert.equal(liveUsageCalls, 2);

  for (let i = 0; i < 2; i++) {
    t.mock.timers.tick(60_000);
    fs.unlinkSync(tokenFile);
    fs.mkdirSync(tokenFile, { recursive: true });
    await assert.rejects(service.readQuota(deps, true), /grant revoked/);
    assert.equal(liveUsageCalls, 2);

    fs.rmdirSync(tokenFile);
    writePrivateJsonAtomic(tokenFile, login('a@example.test'));
    const [restored] = await service.readQuota(deps, true);
    assert.deepEqual(restored, { accountEmail: 'a@example.test', windows: [] });
    assert.equal(liveUsageCalls, 2);
  }

  failing = false;
  writePrivateJsonAtomic(tokenFile, login('b@example.test'));
  const rows = await service.readQuota(deps, true);
  assert.equal(liveUsageCalls, 3);
  assert.equal(rows[0].accountEmail, 'b@example.test');
  assert.equal(rows[0].windows[0].remainingFraction, 0.8);
});

test('initial credential store failure cools down and clears immediately once readable', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const { service, deps: fixtureDeps, tokenFile, add } = quotaFixture(t);
  const deps = { ...fixtureDeps, providerRuntimeState: new Map() };
  await add('b@example.test');
  let liveUsageCalls = 0;
  deps.execFile = (command, args, options, callback) => {
    if (options.env.HOME === deps.env.HOME && args.includes('usage')) liveUsageCalls++;
    return fixtureDeps.execFile(command, args, options, callback);
  };
  fs.unlinkSync(tokenFile);
  fs.mkdirSync(tokenFile, { recursive: true });
  for (let i = 0; i < 2; i++) await assert.rejects(service.readQuota(deps, true), /live store unavailable/);
  assert.equal(liveUsageCalls, 2);

  t.mock.timers.tick(60_000);
  await assert.rejects(service.readQuota(deps, true), /live store unavailable/);
  assert.equal(liveUsageCalls, 2);

  fs.rmdirSync(tokenFile);
  writePrivateJsonAtomic(tokenFile, login('a@example.test'));
  const rows = await service.readQuota(deps, true);
  assert.equal(liveUsageCalls, 3);
  assert.deepEqual(rows.map(row => [row.accountEmail, row.windows[0]?.remainingFraction]),
    [['a@example.test', 0.3], ['b@example.test', 0.8]]);
});

test('readQuota reads the switched login with the new login key after a queued switch', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const { deps: fixtureDeps, tokenFile, homes, add } = quotaFixture(t);
  const home = path.resolve(tokenFile, '../../..');
  const baseStore = createCliCredentialStore({ home, env: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true' } });
  const replaceEntered = Promise.withResolvers();
  const replaceGate = Promise.withResolvers();
  let gateReplace = false;
  const service = createAntigravityCliAccountService({
    homes,
    loginStore: {
      read: () => baseStore.read(),
      async replace(expected, contents) {
        if (gateReplace) {
          gateReplace = false;
          replaceEntered.resolve();
          await replaceGate.promise;
        }
        return baseStore.replace(expected, contents);
      }
    },
    login: async () => {
      const credential = parseCliCredential((await baseStore.read()).contents);
      if (!credential) throw credentialError('cliNoLogin');
      return credential;
    }
  });
  const deps = { ...fixtureDeps, providerRuntimeState: new Map() };
  await add('a@example.test');
  const bId = await add('b@example.test');
  writePrivateJsonAtomic(tokenFile, login('a@example.test'));
  let liveUsageCalls = 0;
  deps.execFile = (command, args, options, callback) => {
    if (options.env.HOME === deps.env.HOME && args.includes('usage')) {
      liveUsageCalls++;
      const current = JSON.parse(fs.readFileSync(tokenFile, 'utf8'));
      if (current.id_token_email === 'a@example.test') {
        queueMicrotask(() => callback(new Error('auth failed for A')));
        return { kill() {} };
      }
    }
    return fixtureDeps.execFile(command, args, options, callback);
  };
  for (let i = 0; i < 2; i++) {
    const [live] = await service.readQuota(deps, true);
    assert.deepEqual(live, { accountEmail: 'a@example.test', windows: [] });
  }
  assert.equal(liveUsageCalls, 2);

  const envGate = Promise.withResolvers();
  const envEntered = Promise.withResolvers();
  const readPromise = service.readQuota({
    ...deps,
    resolveLimitsCliEnv: async env => {
      envEntered.resolve();
      await envGate.promise;
      return env;
    }
  }, true);
  await envEntered.promise;
  gateReplace = true;
  const switchPromise = service.switchTo(bId);
  await replaceEntered.promise;
  envGate.resolve();
  await new Promise(resolve => setImmediate(resolve));
  replaceGate.resolve();
  const [switched, rows] = await Promise.all([switchPromise, readPromise]);
  assert.equal(switched.ok, true);
  assert.equal(liveUsageCalls, 3);
  assert.equal(rows[0].accountEmail, 'b@example.test');
  assert.equal(rows[0].windows[0].remainingFraction, 0.8);
  assert.equal(rows[1].accountEmail, 'a@example.test');
});

test('aborted probe during credential store read throws AbortError without clearing cooldown', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const { readLiveCliQuota } = require('../../src/shared/providers/antigravity/cliQuota');
  const { deps: fixtureDeps, tokenFile, homes, add } = quotaFixture(t);
  const home = path.resolve(tokenFile, '../../..');
  const baseStore = createCliCredentialStore({ home, env: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true' } });
  let readEntered = null;
  let readGate = null;
  const service = createAntigravityCliAccountService({
    homes,
    loginStore: {
      async read() {
        if (readGate) {
          const gate = readGate;
          const entered = readEntered;
          readGate = null;
          readEntered = null;
          entered.resolve();
          return gate.promise;
        }
        return baseStore.read();
      },
      replace: (expected, contents) => baseStore.replace(expected, contents)
    },
    login: async () => {
      const credential = parseCliCredential((await baseStore.read()).contents);
      if (!credential) throw credentialError('cliNoLogin');
      return credential;
    }
  });
  const deps = { ...fixtureDeps, providerRuntimeState: new Map() };
  await add('a@example.test');
  const bId = await add('b@example.test');
  writePrivateJsonAtomic(tokenFile, login('a@example.test'));
  deps.execFile = (command, args, options, callback) => {
    if (options.env.HOME === deps.env.HOME && args.includes('usage')) {
      queueMicrotask(() => callback(new Error('auth failed for A')));
      return { kill() {} };
    }
    return fixtureDeps.execFile(command, args, options, callback);
  };
  for (let i = 0; i < 2; i++) {
    const [live] = await service.readQuota(deps, true);
    assert.deepEqual(live, { accountEmail: 'a@example.test', windows: [] });
  }
  assert.equal(deps.providerRuntimeState.has('antigravity.cli-live-backoff'), true);

  // stopProbes() during readProfiles()'s loginStore.read().
  readEntered = Promise.withResolvers();
  readGate = Promise.withResolvers();
  const profileGate = readGate;
  const profileRead = assert.rejects(service.readQuota(deps, true), { name: 'AbortError' });
  await readEntered.promise;
  const pausePromise = service.setEnabled(bId, false);
  profileGate.resolve({ contents: null });
  await Promise.all([profileRead, pausePromise]);
  assert.equal(deps.providerRuntimeState.has('antigravity.cli-live-backoff'), true);

  // Caller abort during readQuota(deps, false)'s loginStore.read().
  readEntered = Promise.withResolvers();
  readGate = Promise.withResolvers();
  const liveGate = readGate;
  const controller = new AbortController();
  const liveRead = assert.rejects(service.readQuota({ ...deps, signal: controller.signal }, false), { name: 'AbortError' });
  await readEntered.promise;
  controller.abort();
  liveGate.resolve({ contents: null });
  await liveRead;
  assert.equal(deps.providerRuntimeState.has('antigravity.cli-live-backoff'), true);

  // Direct readLiveCliQuota call with an already-aborted signal preserves cooldown.
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(readLiveCliQuota({ ...deps, signal: aborted.signal, liveLoginKey: 'different' }), { name: 'AbortError' });
  assert.equal(deps.providerRuntimeState.has('antigravity.cli-live-backoff'), true);
});

test('readQuota skips credential reads with no saved accounts and clears cooldown when includeSaved is false', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const { service, deps: fixtureDeps, tokenFile, add } = quotaFixture(t);
  const deps = { ...fixtureDeps, providerRuntimeState: new Map() };
  let liveReads = 0;
  writePrivateJsonAtomic(tokenFile, login('a@example.test'));
  const noSaved = createAntigravityCliAccountService({
    homes: { list: () => [], homeFor: () => '', read: async () => null, save: async () => {} },
    loginStore: {
      read: async () => { liveReads++; return { contents: JSON.stringify(login('a@example.test')) }; },
      replace: async () => {}
    },
    login: async () => login('a@example.test')
  });
  await noSaved.readQuota(deps, false);
  assert.equal(liveReads, 0);

  const bId = await add('b@example.test');
  writePrivateJsonAtomic(tokenFile, login('a@example.test'));
  let liveUsageCalls = 0;
  deps.execFile = (command, args, options, callback) => {
    if (options.env.HOME === deps.env.HOME && args.includes('usage')) {
      liveUsageCalls++;
      const current = JSON.parse(fs.readFileSync(tokenFile, 'utf8'));
      if (current.id_token_email === 'a@example.test') {
        queueMicrotask(() => callback(new Error('auth failed for A')));
        return { kill() {} };
      }
    }
    return fixtureDeps.execFile(command, args, options, callback);
  };
  for (let i = 0; i < 2; i++) await assert.rejects(service.readQuota(deps, false), /auth failed for A/);
  assert.equal(liveUsageCalls, 2);

  t.mock.timers.tick(60_000);
  writePrivateJsonAtomic(tokenFile, login('b@example.test'));
  const live = await service.readQuota(deps, false);
  assert.equal(liveUsageCalls, 3);
  assert.equal(live.accountEmail, 'b@example.test');
  assert.equal(live.windows[0].remainingFraction, 0.8);

  // All saved accounts paused (includeSaved=true, enabledEmails()=[]).
  assert.equal((await service.setEnabled(bId, false)).ok, true);
  writePrivateJsonAtomic(tokenFile, login('a@example.test'));
  for (let i = 0; i < 2; i++) await assert.rejects(service.readQuota(deps, true), /auth failed for A/);
  assert.equal(liveUsageCalls, 5);
  assert.equal(deps.providerRuntimeState.has('antigravity.cli-live-backoff'), true);

  fs.unlinkSync(tokenFile);
  assert.equal(await service.readQuota(deps, true), null);
  assert.equal(liveUsageCalls, 5);
  assert.equal(deps.providerRuntimeState.has('antigravity.cli-live-backoff'), false);
});

test('LimitsRuntime recovers a healthy account immediately after an external switch during CLI backoff', async t => {
  const { createLimitsRuntime } = require('../../src/shared/limits/runtime');
  const { service, deps: fixtureDeps, tokenFile, add } = quotaFixture(t);
  await add('a@example.test');
  await add('b@example.test');
  writePrivateJsonAtomic(tokenFile, login('a@example.test'));
  let now = Date.parse('2027-01-02T10:00:00Z');
  let liveUsageCalls = 0;
  let bFraction = 0.8;
  const deps = {
    ...fixtureDeps,
    now: () => now,
    random: () => 0.5,
    autoStart: false,
    autoRetry: false,
    execFile(command, args, options, callback) {
      const email = JSON.parse(fs.readFileSync(path.join(options.env.HOME, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'utf8')).id_token_email;
      if (args.includes('usage') && options.env.HOME === fixtureDeps.env.HOME) liveUsageCalls++;
      if (args.includes('usage') && email === 'a@example.test') {
        queueMicrotask(() => callback(new Error('auth failed for A')));
        return { kill() {} };
      }
      if (args.includes('usage') && email === 'b@example.test') {
        queueMicrotask(() => callback(null, JSON.stringify({
          status: 'SUCCESS', num_turns: 0, command: { data: { groups: [{
            name: 'Gemini Models', buckets: [{ window: 'weekly', remaining_fraction: bFraction }]
          }] } }
        })));
        return { kill() {} };
      }
      return fixtureDeps.execFile(command, args, options, callback);
    }
  };
  const runtime = createLimitsRuntime({ limitProviders: ['antigravity'], antigravityQuotaSource: 'cli' }, {
    ...deps,
    antigravityCliQuota: (d, inc) => service.readQuota(d, inc)
  });
  t.after(() => runtime.stop());
  const rows = () => runtime.getSnapshot().providers
    .map(row => [row.accountEmail, row.status, row.windows[0]?.remainingPercent])
    .sort();
  const advancePastRetry = (fallbackMs) => {
    const retryAt = Date.parse(runtime.getDiagnostics().providers[0]?.retryAt || '');
    now = Number.isFinite(retryAt) ? Math.max(now + fallbackMs, retryAt + 1) : now + fallbackMs;
  };
  const r1 = await runtime.refresh({ provider: 'antigravity' }, 'interval');
  assert.equal(Boolean(r1.deferred), false);
  assert.equal(liveUsageCalls, 1);
  advancePastRetry(30_000);
  const r2 = await runtime.refresh({ provider: 'antigravity' }, 'interval');
  assert.equal(Boolean(r2.deferred), false);
  assert.equal(liveUsageCalls, 2);
  assert.deepEqual(rows(), [['a@example.test', 'unavailable', undefined], ['b@example.test', 'ok', 80]]);

  advancePastRetry(60_000);
  const r3 = await runtime.refresh({ provider: 'antigravity' }, 'interval');
  assert.equal(Boolean(r3.deferred), false);
  assert.equal(liveUsageCalls, 2);

  bFraction = 0.55;
  writePrivateJsonAtomic(tokenFile, login('b@example.test'));
  advancePastRetry(120_000);
  const r4 = await runtime.refresh({ provider: 'antigravity' }, 'interval');
  assert.equal(Boolean(r4.deferred), false);
  assert.equal(liveUsageCalls, 3);
  assert.deepEqual(rows(), [['a@example.test', 'unavailable', undefined], ['b@example.test', 'ok', 55]]);
});
