'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { CredentialStore, writePrivateJsonAtomic } = require('../../src/shared/credentialStore');
const { createAntigravityCliAccountService } = require('../../src/electron/providers/antigravity/cliAccountService');
const { createCliCredentialStore } = require('../../src/electron/providers/antigravity/cliCredentials');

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
    isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: value => Buffer.from(value).reverse(), decryptString: bytes => bytes.reverse().toString()
  };
  const service = createAntigravityCliAccountService({ storage, readEmail: options.readEmail, getCredentialStore: () => credentialStore, loginStore,
    onSwitched: () => { refreshes++; } });
  return { tokenFile, credentialStore, storage, service, refreshes: () => refreshes };
}

test('saves CLI accounts, restores a selected login, and preserves the departing login', async (t) => {
  const { service, tokenFile, credentialStore, refreshes } = fixture(t);
  const first = login('alice@example.test');
  const second = login('bob@example.test');
  credentialStore.writeAntigravityCredential('linked-google', { refreshToken: 'fixture-linked' });

  writePrivateJsonAtomic(tokenFile, first);
  const savedFirst = await service.saveCurrent();
  assert.equal(savedFirst.ok, true);
  assert.equal(savedFirst.accounts[0].accountEmail, first.id_token_email);
  assert.equal(savedFirst.activeId, savedFirst.accounts[0].id);
  assert.doesNotMatch(fs.readFileSync(credentialStore.filePath, 'utf8'), /fixture-access|fixture-refresh/);
  assert.doesNotMatch(JSON.stringify(savedFirst), /fixture-access|fixture-refresh/);

  writePrivateJsonAtomic(tokenFile, second);
  const savedSecond = await service.saveCurrent();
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
  const first = await service.saveCurrent();
  contents = next;
  const second = await service.saveCurrent();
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
  assert.deepEqual(await service.saveCurrent(), { ok: false, errorCode: 'cliNoLogin' });
  const first = login('alice@example.test');
  writePrivateJsonAtomic(tokenFile, first);
  const saved = await service.saveCurrent();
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
  assert.deepEqual(await service.saveCurrent(), { ok: false, errorCode: 'cliStoreUnavailable' });
  const expired = new Date(Date.now() - 61 * 60 * 1000);
  fs.utimesSync(marker, expired, expired);
  assert.equal((await service.saveCurrent()).ok, true);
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

test('uses the CLI status flag only when advertised and accepts only an explicit Google login', async t => {
  const { readAntigravityCliEmail } = require('../../src/shared/providers/antigravity/cliQuota');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-agy-status-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, process.platform === 'win32' ? 'agy.exe' : 'agy'), '');
  let help = 'Usage: agy login';
  let status = 'Signed in as Alice@Example.test (Google OAuth).\n';
  const commands = [];
  const deps = {
    env: { PATH: dir },
    execFile(_command, args, _options, callback) {
      commands.push(args);
      queueMicrotask(() => args[0] === 'help' ? callback(null, '', help) : callback(null, status, ''));
      return {};
    }
  };
  assert.equal(await readAntigravityCliEmail(deps), null);
  assert.deepEqual(commands, [['help', 'login']]);
  help += '\n  --status    Check authentication status';
  assert.equal(await readAntigravityCliEmail(deps), 'alice@example.test');
  assert.deepEqual(commands.at(-1), ['login', '--status']);
  status = 'Could not verify alice@example.test';
  assert.equal(await readAntigravityCliEmail(deps), null);
});

test('an unavailable encryption backend never replaces the CLI login or stores a plaintext fallback', async t => {
  const { service, tokenFile, storage, credentialStore } = fixture(t);
  const first = login('alice@example.test');
  writePrivateJsonAtomic(tokenFile, first);
  storage.isEncryptionAvailable = () => false;
  assert.deepEqual(await service.saveCurrent(), { ok: false, errorCode: 'credentialStorageUnavailable' });
  assert.equal(fs.existsSync(credentialStore.filePath), false);
  storage.isEncryptionAvailable = () => true;
  const saved = await service.saveCurrent();
  const second = login('bob@example.test');
  writePrivateJsonAtomic(tokenFile, second);
  storage.isEncryptionAvailable = () => false;
  assert.deepEqual(await service.switchTo(saved.activeId), { ok: false, errorCode: 'credentialStorageUnavailable' });
  assert.deepEqual(JSON.parse(fs.readFileSync(tokenFile, 'utf8')), second);
});

test('the switcher keeps an externally signed-in account when leaving it and verifies the next login', async t => {
  const { service, tokenFile } = fixture(t);
  writePrivateJsonAtomic(tokenFile, login('alice@example.test'));
  const saved = await service.saveCurrent();
  writePrivateJsonAtomic(tokenFile, login('bob@example.test'));
  const external = await service.state();
  assert.equal(external.activeEmail, 'bob@example.test');
  assert.equal(external.accounts.length, 1);
  const result = await service.switchTo(saved.activeId);
  assert.equal(result.accounts.length, 2);
  assert.equal(result.activeEmail, 'alice@example.test');
  assert.equal((await service.switchTo(external.activeId)).activeEmail, 'bob@example.test');
});
