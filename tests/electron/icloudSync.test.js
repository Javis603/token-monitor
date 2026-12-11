'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  atomicWriteJson,
  createIcloudSyncStore,
  deviceFilenameForId,
  MAX_ICLOUD_DOCUMENT_BYTES,
  pathState,
  readJsonFile,
  safePathForDisplay,
  syncDirectory,
  writerFilenameForId
} = require('../../src/electron/icloudSync');
const { encodeFixedRangeSnapshot, FIXED_RANGE_PAGE_BYTES } = require('../../src/shared/fixedRangeSync');

function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'token-monitor-icloud-'));
  return {
    root,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true })
  };
}

function device(deviceId, tokens = 1) {
  const now = '2026-09-06T10:00:00.000Z';
  return {
    deviceId,
    hostname: deviceId,
    platform: 'darwin-arm64',
    updatedAt: now,
    receivedAt: now,
    agentVersion: 'test',
    today: { totalTokens: tokens, clients: { codex: tokens }, models: { 'gpt-test': tokens } },
    month: { totalTokens: tokens, clients: { codex: tokens }, models: { 'gpt-test': tokens } },
    allTime: { totalTokens: tokens, clients: { codex: tokens }, models: { 'gpt-test': tokens } },
    historyAvailable: true,
    history: { daily: [{ date: '2026-09-06', tokens }], monthly: [], summary: {} },
    secret: 'must-not-enter-iCloud',
    nested: { cookie: 'must-not-enter-iCloud', safe: true }
  };
}

function subscription(id, provider = 'codex') {
  return {
    id,
    provider,
    planName: 'Test',
    amountMinor: 2000,
    currency: 'USD',
    interval: 'month',
    intervalCount: 1,
    startDate: '2026-01-01',
    topUps: [],
    autoRenew: true,
    updatedAt: '2026-09-06T10:00:00.000Z'
  };
}

function storeFor(root, writerId) {
  return createIcloudSyncStore({
    platform: 'darwin',
    home: root,
    cloudDocsRoot: path.join(root, 'CloudDocs'),
    writerId
  });
}

test('iCloud path discovery is platform-gated and diagnostics never need a username', async () => {
  const root = makeRoot();
  try {
    const unsupported = await pathState({ platform: 'win32', home: root.root, cloudDocsRoot: path.join(root.root, 'CloudDocs') });
    assert.equal(unsupported.supported, false);
    assert.equal(unsupported.available, false);
    assert.equal(unsupported.status, 'unsupported');
    assert.match(safePathForDisplay('/Users/alice/Library/Mobile Documents/com~apple~CloudDocs/Token Monitor/sync-v1', '/Users/bob'), /^\[redacted\]/);
  } finally {
    root.cleanup();
  }
});

test('a sync-root creation failure reports error without claiming iCloud is ready', async () => {
  const root = makeRoot();
  try {
    const cloudDocs = path.join(root.root, 'CloudDocs');
    const syncRoot = path.join(cloudDocs, 'Token Monitor', 'sync-v1');
    fs.mkdirSync(path.dirname(syncRoot), { recursive: true });
    fs.writeFileSync(syncRoot, 'not a directory');
    const store = storeFor(root.root, 'writer-a');
    const discovered = await store.discoverDevices();
    assert.equal(discovered.status.state, 'error');
    assert.equal(discovered.status.reason, 'root-create-failed');
    assert.equal(discovered.status.available, true);
    assert.ok(discovered.errors.some((entry) => entry.category === 'root-create-failed'));
  } finally {
    root.cleanup();
  }
});

test('separate writers converge on device files and atomic writes strip credentials', async () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root.root, 'CloudDocs'), { recursive: true });
    const first = storeFor(root.root, 'writer-a');
    const second = storeFor(root.root, 'writer-b');
    await first.writeDevice(device('mac-a', 10));
    await second.writeDevice(device('mac-b', 20));

    const discovered = await first.discoverDevices();
    assert.deepEqual(discovered.records.map((entry) => entry.deviceId), ['mac-a', 'mac-b']);
    assert.equal(discovered.status.state, 'available');
    const devicePath = path.join(discovered.status.devicesRoot, deviceFilenameForId('mac-a'));
    const stored = JSON.parse(fs.readFileSync(devicePath, 'utf8'));
    assert.equal(stored.record.secret, undefined);
    assert.equal(stored.record.nested, undefined);
    assert.equal(stored.record.today.totalTokens, 10);
    // Windows does not expose POSIX mode bits; the atomic-write test below
    // still verifies that the private mode is requested and applied, while
    // macOS continues to assert the real filesystem permission guarantee.
    if (process.platform === 'darwin') assert.equal(fs.statSync(devicePath).mode & 0o777, 0o600);
  } finally {
    root.cleanup();
  }
});

test('same-writer device mutations serialize so an older revision cannot finish last', async () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root.root, 'CloudDocs'), { recursive: true });
    const store = storeFor(root.root, 'writer-a');
    const [first, second] = await Promise.all([
      store.writeDevice(device('mac-a', 10)),
      store.writeDevice(device('mac-a', 20))
    ]);
    assert.equal(first.revision, 1);
    assert.equal(second.revision, 2);
    const discovered = await store.discoverDevices();
    assert.equal(discovered.records[0].periods.today.totalTokens, 20);
    assert.equal(discovered.documents[0].revision, 2);
  } finally {
    root.cleanup();
  }
});

test('store close rejects new mutations and drains device, subscription, deletion, and ledger queues', async () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root.root, 'CloudDocs'), { recursive: true });
    const ledgerPath = path.join(root.root, 'revision-ledger.json');
    const base = fs.promises;
    let blockWrites = true;
    let blocked = false;
    let releaseBlockedWrite;
    const writeGate = new Promise((resolve) => { releaseBlockedWrite = resolve; });
    const delayedFs = {
      ...base,
      open: async (...args) => {
        const filename = String(args[0] || '');
        if (blockWrites && filename.endsWith('.tmp') && !blocked) {
          blocked = true;
          await writeGate;
        }
        return base.open(...args);
      },
      // This macOS-only store is exercised on Windows CI too. A concurrent
      // ledger reader can briefly prevent replacing the destination there.
      rename: async (from, to) => {
        for (let attempt = 0; ; attempt += 1) {
          try {
            return await base.rename(from, to);
          } catch (error) {
            if (process.platform !== 'win32' || to !== ledgerPath || error.code !== 'EPERM' || attempt >= 19) throw error;
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        }
      }
    };
    const store = createIcloudSyncStore({
      platform: 'darwin',
      home: root.root,
      cloudDocsRoot: path.join(root.root, 'CloudDocs'),
      writerId: 'writer-a',
      revisionLedgerPath: ledgerPath,
      fsApi: delayedFs
    });
    const pendingDevice = store.writeDevice(device('mac-a', 1));
    const pendingSubscriptions = store.writeSubscriptions([], '');
    const pendingDelete = store.deleteDevice('mac-a');
    for (let attempt = 0; attempt < 2000 && !blocked; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    assert.equal(blocked, true);

    const closing = store.close();
    assert.strictEqual(store.close(), closing);
    assert.strictEqual(store.whenIdle(), closing);
    let closed = false;
    closing.then(() => { closed = true; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(closed, false);
    await assert.rejects(() => store.writeDevice(device('mac-b')), { code: 'icloud_stopped' });
    await assert.rejects(() => store.writeSubscriptions([], ''), { code: 'icloud_stopped' });
    await assert.rejects(() => store.deleteDevice('mac-a'), { code: 'icloud_stopped' });

    blockWrites = false;
    releaseBlockedWrite();
    await Promise.all([pendingDevice, pendingSubscriptions, pendingDelete, closing]);
  } finally {
    root.cleanup();
  }
});

test('temporary, unknown, malformed and symlinked device files cannot erase last-good data', async () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root.root, 'CloudDocs'), { recursive: true });
    const store = storeFor(root.root, 'writer-a');
    await store.writeDevice(device('mac-a', 33));
    const paths = store.status();
    const knownDevicePath = path.join(paths.devicesRoot, deviceFilenameForId('mac-a'));
    await fs.promises.unlink(knownDevicePath);
    const missing = await store.discoverDevices();
    assert.equal(missing.records[0].periods.today.totalTokens, 33);
    await store.writeDevice(device('mac-a', 34));
    fs.writeFileSync(path.join(paths.devicesRoot, '.device-in-progress.tmp'), '{');
    fs.writeFileSync(path.join(paths.devicesRoot, 'unknown.json'), '{}');
    fs.writeFileSync(knownDevicePath, '{bad json');
    const discovered = await store.discoverDevices();
    assert.equal(discovered.records[0].periods.today.totalTokens, 34);
    assert.ok(discovered.errors.some((entry) => entry.filename === deviceFilenameForId('mac-a')));

    const outside = path.join(root.root, 'outside.json');
    fs.writeFileSync(outside, '{}');
    if (process.platform === 'win32') return;
    fs.rmSync(knownDevicePath);
    fs.symlinkSync(outside, knownDevicePath);
    const symlinked = await store.discoverDevices();
    assert.equal(symlinked.records.length, 1);
    assert.ok(symlinked.errors.some((entry) => entry.category === 'symlink-not-allowed'));
  } finally {
    root.cleanup();
  }
});

test('symlink open failures are classified separately from missing or malformed files', async () => {
  const fakeFs = {
    open: async () => {
      throw Object.assign(new Error('symbolic link refused'), { code: 'ELOOP' });
    }
  };
  const result = await readJsonFile(fakeFs, '/tmp/symlink.json', 1024, 'darwin');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'symlink-not-allowed');
});

test('device deletion is explicit, recoverable by a later writer, and rejects traversal ids', async () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root.root, 'CloudDocs'), { recursive: true });
    const store = storeFor(root.root, 'writer-a');
    await store.writeDevice(device('mac-a', 2));
    await assert.rejects(() => store.writeDevice(device('../outside')), { code: 'invalid_device_id' });
    await assert.rejects(() => store.deleteDevice('../outside'), { code: 'invalid_device_id' });
    const deleted = await store.deleteDevice('mac-a');
    assert.equal(deleted.deleted, true);
    assert.equal((await store.discoverDevices()).records.length, 0);
    const deletionPath = path.join(store.status().deletionsRoot, writerFilenameForId('writer-a'));
    assert.equal((await fs.promises.stat(deletionPath)).isFile(), true);
    assert.equal((await fs.promises.stat(path.join(store.status().devicesRoot, deviceFilenameForId('mac-a')))).isFile(), true);
    await store.writeDevice(device('mac-a', 3));
    assert.equal((await store.discoverDevices()).records[0].periods.today.totalTokens, 3);
  } finally {
    root.cleanup();
  }
});

test('subscription winner is deterministic by counter then writer id and stale bases are rejected', async () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root.root, 'CloudDocs'), { recursive: true });
    const alpha = storeFor(root.root, 'alpha');
    const beta = storeFor(root.root, 'beta');
    const first = await alpha.writeSubscriptions([subscription('first')]);
    const betaBase = await beta.discoverSubscriptions();
    await beta.writeSubscriptions([subscription('second', 'claude')], { baseRevision: betaBase.revisionToken });
    const current = await alpha.discoverSubscriptions();
    assert.equal(current.winner.writerId, 'beta');
    assert.equal(current.winner.revision.counter, 2);
    await assert.rejects(
      () => alpha.writeSubscriptions([subscription('stale')], { baseRevision: first.revisionToken }),
      { code: 'stale_write' }
    );

    const paths = alpha.status();
    const tied = (writerId, subscriptions) => ({
      schemaVersion: 2,
      kind: 'subscriptions',
      writerId,
      revision: { counter: 9, writerId },
      updatedAt: '2026-09-06T10:00:00.000Z',
      subscriptions
    });
    await atomicWriteJson(fs.promises, path.join(paths.subscriptionsRoot, writerFilenameForId('alpha')), tied('alpha', [subscription('alpha-tie')]));
    await atomicWriteJson(fs.promises, path.join(paths.subscriptionsRoot, writerFilenameForId('zulu')), tied('zulu', [subscription('zulu-tie')]));
    assert.equal((await alpha.discoverSubscriptions()).winner.writerId, 'zulu');
  } finally {
    root.cleanup();
  }
});

test('iCloud custom icons promote the list and an older snapshot cannot win after an icon is reset', async () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root.root, 'CloudDocs'), { recursive: true });
    const alpha = storeFor(root.root, 'alpha');
    const beta = storeFor(root.root, 'beta');
    const service = { ...subscription('custom', 'custom'), customName: 'Mosaic', customIcon: 'emoji:🎨' };
    await alpha.writeSubscriptions([service]);
    const read = await beta.discoverSubscriptions();
    assert.equal(read.winner.schemaVersion, 3);
    assert.equal(read.winner.subscriptions[0].customIcon, service.customIcon);
    await beta.writeSubscriptions([{ ...service, customIcon: '' }], { baseRevision: read.revisionToken });
    const old = {
      ...read.winner, schemaVersion: 2, writerId: 'older', revision: { counter: 99, writerId: 'older' },
      subscriptions: [subscription('outdated')]
    };
    await atomicWriteJson(fs.promises, path.join(alpha.status().subscriptionsRoot, writerFilenameForId('older')), old);
    const { winner } = await alpha.discoverSubscriptions();
    assert.equal(winner.schemaVersion, 3);
    assert.equal(winner.writerId, 'beta');
    assert.equal(winner.subscriptions[0].id, service.id);
    assert.equal(winner.subscriptions[0].customIcon, undefined);
  } finally {
    root.cleanup();
  }
});

test('iCloud remembers a remote icon snapshot across restart and refuses a temporary fallback', async () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root.root, 'CloudDocs'), { recursive: true });
    const alpha = storeFor(root.root, 'alpha');
    const beta = storeFor(root.root, 'beta');
    const service = { ...subscription('custom', 'custom'), customName: 'Mosaic', customIcon: 'emoji:🎨' };
    const fallback = await beta.writeSubscriptions([subscription('fallback')]);
    const beforeIcon = await alpha.discoverSubscriptions();
    await alpha.writeSubscriptions([service], { baseRevision: beforeIcon.revisionToken });
    const observed = await beta.discoverSubscriptions();
    assert.equal(observed.winner.schemaVersion, 3);
    const filename = path.join(alpha.status().subscriptionsRoot, writerFilenameForId('alpha'));
    const hidden = path.join(root.root, 'unavailable-alpha.json');
    fs.renameSync(filename, hidden);

    const restarted = storeFor(root.root, 'beta');
    const unavailable = await restarted.discoverSubscriptions();
    assert.equal(unavailable.winner, null);
    assert.ok(unavailable.errors.some(({category}) => category === 'subscription-snapshot-unavailable'));
    await assert.rejects(
      () => restarted.writeSubscriptions([subscription('overwritten')], { baseRevision: fallback.revisionToken }),
      { code: 'subscription_discovery_incomplete' }
    );

    fs.renameSync(hidden, filename);
    const resumed = await restarted.discoverSubscriptions();
    assert.equal(resumed.revisionToken, observed.revisionToken);
    assert.equal(resumed.winner.subscriptions[0].customIcon, service.customIcon);
    const saved = await restarted.writeSubscriptions([{ ...service, customName: 'Updated' }], { baseRevision: resumed.revisionToken });
    assert.equal(saved.winner.subscriptions[0].customName, 'Updated');
  } finally {
    root.cleanup();
  }
});

test('iCloud storage performs core read/write/reconcile through injected async filesystem APIs', async () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root.root, 'CloudDocs'), { recursive: true });
    const calls = [];
    const call = (name, operation) => {
      calls.push(name);
      const result = operation();
      assert.equal(typeof result?.then, 'function', `${name} must return a Promise`);
      return result;
    };
    const wrapHandle = (handle) => new Proxy(handle, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver);
        if (typeof value !== 'function') return value;
        return (...args) => call(`handle.${String(property)}`, () => value.apply(target, args));
      }
    });
    const asyncFs = {
      lstat: (...args) => call('lstat', () => fs.promises.lstat(...args)),
      mkdir: (...args) => call('mkdir', () => fs.promises.mkdir(...args)),
      readdir: (...args) => call('readdir', () => fs.promises.readdir(...args)),
      rename: (...args) => call('rename', () => fs.promises.rename(...args)),
      chmod: (...args) => call('chmod', () => fs.promises.chmod(...args)),
      unlink: (...args) => call('unlink', () => fs.promises.unlink(...args)),
      open: (...args) => call('open', async () => wrapHandle(await fs.promises.open(...args)))
    };
    const store = createIcloudSyncStore({
      platform: 'darwin',
      home: root.root,
      cloudDocsRoot: path.join(root.root, 'CloudDocs'),
      writerId: 'writer-a',
      fsApi: asyncFs
    });

    await store.writeDevice(device('mac-a', 11));
    const discovered = await store.discoverDevices();
    assert.equal(discovered.records[0].periods.today.totalTokens, 11);
    assert.ok(calls.includes('lstat'));
    assert.ok(calls.includes('mkdir'));
    assert.ok(calls.includes('readdir'));
    assert.ok(calls.includes('open'));
    assert.ok(calls.includes('handle.writeFile'));
    assert.ok(calls.includes('handle.stat'));
    assert.ok(calls.includes('handle.readFile'));
    assert.ok(calls.includes('handle.sync'));
    assert.ok(calls.includes('handle.close'));
    assert.ok(calls.includes('rename'));
  } finally {
    root.cleanup();
  }
});

test('oversized device documents are rejected before JSON parsing and keep last-good data', async () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root.root, 'CloudDocs'), { recursive: true });
    const store = storeFor(root.root, 'writer-a');
    await store.writeDevice(device('mac-a', 11));
    const target = path.join(store.status().devicesRoot, deviceFilenameForId('mac-a'));
    await fs.promises.writeFile(target, '{'.repeat(MAX_ICLOUD_DOCUMENT_BYTES + 1));
    const discovered = await store.discoverDevices();
    assert.equal(discovered.records[0].periods.today.totalTokens, 11);
    assert.ok(discovered.errors.some((entry) => entry.category === 'document-too-large'));
    assert.equal(discovered.errors.some((entry) => entry.category === 'invalid-json'), false);
  } finally {
    root.cleanup();
  }
});

test('a file that disappears during read keeps last-good data without masquerading as malformed JSON', async () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root.root, 'CloudDocs'), { recursive: true });
    let failReads = false;
    const flakyFs = {
      ...fs.promises,
      open: async (...args) => {
        const handle = await fs.promises.open(...args);
        return new Proxy(handle, {
          get(target, property, receiver) {
            if (property === 'readFile') {
              return async (...readArgs) => {
                if (failReads) throw Object.assign(new Error('replaced by File Provider'), { code: 'ENOENT' });
                return target.readFile(...readArgs);
              };
            }
            const value = Reflect.get(target, property, receiver);
            return typeof value === 'function' ? value.bind(target) : value;
          }
        });
      }
    };
    const store = createIcloudSyncStore({
      platform: 'darwin',
      home: root.root,
      cloudDocsRoot: path.join(root.root, 'CloudDocs'),
      writerId: 'writer-a',
      fsApi: flakyFs
    });
    await store.writeDevice(device('mac-a', 12));
    failReads = true;
    const discovered = await store.discoverDevices();
    assert.equal(discovered.records[0].periods.today.totalTokens, 12);
    assert.ok(discovered.errors.some((entry) => entry.category === 'missing'));
    assert.equal(discovered.errors.some((entry) => entry.category === 'invalid-json'), false);
  } finally {
    root.cleanup();
  }
});

test('same-handle reads do not follow a path replacement after open', async () => {
  const root = makeRoot();
  try {
    const target = path.join(root.root, 'document.json');
    const replacement = `${target}.old`;
    await fs.promises.writeFile(target, JSON.stringify({ source: 'old' }));
    let swapped = false;
    const raceFs = {
      ...fs.promises,
      open: async (...args) => {
        const handle = await fs.promises.open(...args);
        if (args[0] === target && !swapped) {
          swapped = true;
          await fs.promises.rename(target, replacement);
          await fs.promises.writeFile(target, JSON.stringify({ source: 'new' }));
        }
        return handle;
      }
    };
    const result = await readJsonFile(raceFs, target, 1024, 'darwin');
    assert.deepEqual(result, { ok: true, value: { source: 'old' } });
    assert.deepEqual(JSON.parse(await fs.promises.readFile(target, 'utf8')), { source: 'new' });
  } finally {
    root.cleanup();
  }
});

test('same-handle oversized reads are rejected before handle.readFile', async () => {
  const maxBytes = 32;
  let readCalls = 0;
  let openFlags = null;
  const fakeFs = {
    open: async (_target, flags) => {
      openFlags = flags;
      return {
        stat: async () => ({ isFile: () => true, size: maxBytes + 1 }),
        readFile: async () => {
          readCalls += 1;
          return '{}';
        },
        close: async () => {}
      };
    }
  };
  const result = await readJsonFile(fakeFs, '/tmp/oversized.json', maxBytes, 'darwin');
  assert.deepEqual(result, { ok: false, reason: 'document-too-large', size: maxBytes + 1 });
  assert.equal(readCalls, 0);
  if (typeof fs.constants.O_NOFOLLOW === 'number') {
    assert.equal(openFlags & fs.constants.O_NOFOLLOW, fs.constants.O_NOFOLLOW);
  } else {
    assert.equal(openFlags, fs.constants.O_RDONLY || 0);
  }
});

test('oversized writes are rejected before creating a temporary file', async () => {
  const root = makeRoot();
  try {
    const target = path.join(root.root, 'documents', 'device.json');
    await assert.rejects(
      atomicWriteJson(fs.promises, target, { data: 'x'.repeat(128) }, { maxBytes: 32 }),
      { code: 'document_too_large' }
    );
    assert.equal(fs.existsSync(path.dirname(target)), false);
  } finally {
    root.cleanup();
  }
});

test('atomic writes fsync the file and parent directory, preserve 0600, and clean temporary files', async () => {
  const root = makeRoot();
  try {
    const directory = path.join(root.root, 'documents');
    const target = path.join(directory, 'device.json');
    const syncKinds = [];
    const openModes = [];
    const chmodModes = [];
    const base = fs.promises;
    const tracingFs = {
      ...base,
      open: async (file, flags, mode) => {
        openModes.push({ file, flags, mode });
        const handle = await base.open(file, flags, mode);
        return {
          writeFile: (...args) => handle.writeFile(...args),
          sync: async () => {
            syncKinds.push(file === directory ? 'directory' : 'file');
            return handle.sync();
          },
          close: () => handle.close()
        };
      },
      chmod: async (file, mode) => {
        chmodModes.push({ file, mode });
        return base.chmod(file, mode);
      }
    };
    await atomicWriteJson(tracingFs, target, { ok: true }, {
      platform: 'darwin',
      hostPlatform: process.platform
    });
    assert.deepEqual(syncKinds, ['file', 'directory']);
    assert.equal(openModes.find(({ flags }) => flags === 'wx')?.mode, 0o600);
    assert.deepEqual(chmodModes.map(({ mode }) => mode), [0o600]);
    // Windows does not expose POSIX mode bits, but the macOS production path
    // must continue to enforce the private file mode on a POSIX filesystem.
    if (process.platform === 'darwin') assert.equal((await fs.promises.stat(target)).mode & 0o777, 0o600);
    assert.deepEqual(await fs.promises.readdir(directory), ['device.json']);

    const old = await fs.promises.readFile(target, 'utf8');
    const failingFs = {
      ...base,
      rename: async () => { throw Object.assign(new Error('rename failed'), { code: 'EIO' }); }
    };
    await assert.rejects(
      atomicWriteJson(failingFs, target, { replaced: true }, { platform: 'darwin' }),
      { code: 'EIO' }
    );
    assert.equal(await fs.promises.readFile(target, 'utf8'), old);
    assert.deepEqual(await fs.promises.readdir(directory), ['device.json']);

    const unsupportedDirectoryFs = {
      ...base,
      open: async (file, flags, mode) => {
        const handle = await base.open(file, flags, mode);
        if (file !== directory) return handle;
        return {
          sync: async () => { throw Object.assign(new Error('directory sync unsupported'), { code: 'EINVAL' }); },
          close: () => handle.close()
        };
      }
    };
    await assert.rejects(
      atomicWriteJson(unsupportedDirectoryFs, target, { replaced: true }, {
        platform: 'darwin',
        hostPlatform: 'darwin'
      }),
      { code: 'EINVAL' }
    );
  } finally {
    root.cleanup();
  }
});

test('a non-macOS filesystem host can safely downgrade logical macOS directory fsync', async () => {
  const root = makeRoot();
  try {
    const directory = path.join(root.root, 'documents');
    await fs.promises.mkdir(directory, { recursive: true });
    const unsupportedFs = {
      ...fs.promises,
      open: async () => ({
        sync: async () => { throw Object.assign(new Error('not supported'), { code: 'ENOTSUP' }); },
        close: async () => {}
      })
    };
    assert.deepEqual(
      await syncDirectory(unsupportedFs, directory, 'darwin', 'win32'),
      { durable: false, degraded: true }
    );
  } finally {
    root.cleanup();
  }
});

test('device and subscription revisions stay monotonic across restart and temporary missing files', async () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root.root, 'CloudDocs'), { recursive: true });
    const first = storeFor(root.root, 'writer-a');
    const firstDevice = await first.writeDevice(device('mac-a', 1));
    const devicePath = path.join(first.status().devicesRoot, deviceFilenameForId('mac-a'));
    await fs.promises.unlink(devicePath);
    const restarted = storeFor(root.root, 'writer-a');
    const secondDevice = await restarted.writeDevice(device('mac-a', 2));
    assert.equal(firstDevice.revision, 1);
    assert.equal(secondDevice.revision, 2);

    const firstSubscription = await first.writeSubscriptions([subscription('one')]);
    const subscriptionPath = path.join(first.status().subscriptionsRoot, writerFilenameForId('writer-a'));
    await fs.promises.unlink(subscriptionPath);
    const restartedSubscriptions = storeFor(root.root, 'writer-a');
    await assert.rejects(
      () => restartedSubscriptions.writeSubscriptions([subscription('two')]),
      { code: 'subscription_discovery_incomplete' }
    );
    assert.equal(firstSubscription.written.revision.counter, 1);
    assert.equal(fs.existsSync(subscriptionPath), false);
  } finally {
    root.cleanup();
  }
});

test('a subscription save refuses an incomplete discovery rather than losing a reported edit', async () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root.root, 'CloudDocs'), { recursive: true });
    const first = storeFor(root.root, 'mac-a');
    const remote = storeFor(root.root, 'mac-z');
    const initial = await first.writeSubscriptions([subscription('original')]);
    const remoteFile = writerFilenameForId('mac-z');
    let unreadable = false;
    const local = createIcloudSyncStore({
      platform: 'darwin', home: root.root, cloudDocsRoot: path.join(root.root, 'CloudDocs'), writerId: 'mac-b',
      fsApi: {
        ...fs.promises,
        open: async (target, ...args) => {
          if (unreadable && String(target).endsWith(remoteFile)) {
            throw Object.assign(new Error('writer unavailable'), { code: 'EIO' });
          }
          return fs.promises.open(target, ...args);
        }
      }
    });
    await local.discoverSubscriptions();
    await remote.writeSubscriptions([subscription('remote')], { baseRevision: initial.revisionToken });
    unreadable = true;
    await assert.rejects(
      () => local.writeSubscriptions([subscription('local')], { baseRevision: initial.revisionToken }),
      { code: 'subscription_discovery_incomplete' }
    );
    assert.equal(fs.existsSync(path.join(local.status().subscriptionsRoot, writerFilenameForId('mac-b'))), false);
    unreadable = false;
    await assert.rejects(
      () => local.writeSubscriptions([subscription('local')], { baseRevision: initial.revisionToken }),
      { code: 'stale_write' }
    );
    assert.equal((await local.discoverSubscriptions()).winner.subscriptions[0].id, 'remote');
  } finally {
    root.cleanup();
  }
});

test('a restart with an invisible subscription snapshot rejects a stale base instead of resetting it', async () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root.root, 'CloudDocs'), { recursive: true });
    const first = storeFor(root.root, 'writer-a');
    const snapshot = await first.writeSubscriptions([subscription('one')]);
    await fs.promises.unlink(path.join(first.status().subscriptionsRoot, writerFilenameForId('writer-a')));
    const restarted = storeFor(root.root, 'writer-a');
    await assert.rejects(
      () => restarted.writeSubscriptions([subscription('stale')], { baseRevision: snapshot.revisionToken }),
      { code: 'subscription_discovery_incomplete' }
    );
  } finally {
    root.cleanup();
  }
});

test('a missing newer own subscription snapshot cannot be replaced from an older visible writer', async () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root.root, 'CloudDocs'), { recursive: true });
    const older = storeFor(root.root, 'writer-b');
    const own = storeFor(root.root, 'writer-a');
    const first = await older.writeSubscriptions([subscription('old')]);
    const latest = await own.writeSubscriptions([subscription('new')], { baseRevision: first.revisionToken });
    await own.close();
    const ownFilename = writerFilenameForId('writer-a');
    let hidden = true;
    const restarted = createIcloudSyncStore({
      platform: 'darwin', home: root.root, cloudDocsRoot: path.join(root.root, 'CloudDocs'), writerId: 'writer-a',
      fsApi: {
        ...fs.promises,
        readdir: async (directory, ...args) => {
          const files = await fs.promises.readdir(directory, ...args);
          return hidden && String(directory).endsWith('subscriptions')
            ? files.filter((file) => file !== ownFilename)
            : files;
        }
      }
    });
    const incomplete = await restarted.discoverSubscriptions();
    assert.equal(incomplete.winner, null);
    assert.ok(incomplete.errors.length);
    await assert.rejects(
      () => restarted.writeSubscriptions([subscription('overwritten')], { baseRevision: first.revisionToken }),
      { code: 'subscription_discovery_incomplete' }
    );
    assert.equal(JSON.parse(await fs.promises.readFile(path.join(own.status().subscriptionsRoot, ownFilename))).revision.counter, 2);
    hidden = false;
    const recovered = await restarted.discoverSubscriptions();
    assert.equal(recovered.revisionToken, latest.revisionToken);
    assert.equal(recovered.winner.subscriptions[0].id, 'new');
  } finally {
    root.cleanup();
  }
});

test('manual deletion rechecks the current device before writing a tombstone', async () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root.root, 'CloudDocs'), { recursive: true });
    let clock = Date.parse('2026-09-06T10:20:00.000Z');
    const store = createIcloudSyncStore({
      platform: 'darwin', home: root.root, cloudDocsRoot: path.join(root.root, 'CloudDocs'),
      writerId: 'writer-a', now: () => clock, staleAfterMs: 10 * 60 * 1000
    });
    await store.writeDevice(device('remote'));
    const active = device('remote', 2);
    active.updatedAt = '2026-09-06T10:19:00.000Z';
    active.receivedAt = active.updatedAt;
    const updater = storeFor(root.root, 'writer-b');
    await updater.writeDevice(active);
    await assert.rejects(() => store.deleteDevice('remote', { onlyIfStale: true }), { code: 'device_not_stale' });
    assert.equal((await store.discoverDevices()).records[0].periods.today.totalTokens, 2);
    assert.deepEqual(fs.readdirSync(store.status().deletionsRoot), []);

    clock += 11 * 60 * 1000;
    await store.deleteDevice('remote', { onlyIfStale: true });
    assert.equal((await store.discoverDevices()).records.length, 0);
  } finally {
    root.cleanup();
  }
});

test('manual deletion refuses an older stale file when a newer active revision was observed', async () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root.root, 'CloudDocs'), { recursive: true });
    const store = createIcloudSyncStore({
      platform: 'darwin', home: root.root, cloudDocsRoot: path.join(root.root, 'CloudDocs'),
      writerId: 'writer-a', now: () => Date.parse('2026-09-06T10:20:00.000Z')
    });
    const old = await store.writeDevice(device('remote'));
    const target = path.join(store.status().devicesRoot, deviceFilenameForId('remote'));
    const oldBody = await fs.promises.readFile(target, 'utf8');
    const active = device('remote', 2);
    active.updatedAt = '2026-09-06T10:19:00.000Z';
    active.receivedAt = active.updatedAt;
    await store.writeDevice(active);
    assert.equal((await store.discoverDevices()).records[0].periods.today.totalTokens, 2);
    await fs.promises.writeFile(target, oldBody);
    await assert.rejects(() => store.deleteDevice('remote', { onlyIfStale: true }), { code: 'device_not_stale' });
    assert.equal((await store.discoverDevices()).documents[0].revision, old.revision + 1);
    assert.deepEqual(fs.readdirSync(store.status().deletionsRoot), []);
  } finally {
    root.cleanup();
  }
});

test('a reserved but failed subscription counter does not hide the last published snapshot', async () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root.root, 'CloudDocs'), { recursive: true });
    const first = storeFor(root.root, 'writer-a');
    const published = await first.writeSubscriptions([subscription('published')]);
    await first.close();
    const failing = createIcloudSyncStore({
      platform: 'darwin', home: root.root, cloudDocsRoot: path.join(root.root, 'CloudDocs'), writerId: 'writer-a',
      fsApi: {
        ...fs.promises,
        rename: async (from, to) => {
          if (path.dirname(to).endsWith('subscriptions')) throw Object.assign(new Error('offline'), { code: 'EIO' });
          return fs.promises.rename(from, to);
        }
      }
    });
    await assert.rejects(
      () => failing.writeSubscriptions([subscription('failed')], { baseRevision: published.revisionToken }),
      { code: 'EIO' }
    );
    await failing.close();
    const restarted = storeFor(root.root, 'writer-a');
    const discovered = await restarted.discoverSubscriptions();
    assert.equal(discovered.revisionToken, published.revisionToken);
    assert.deepEqual(discovered.errors, []);
    const next = await restarted.writeSubscriptions([subscription('next')], { baseRevision: published.revisionToken });
    assert.equal(next.written.revision.counter, 3);
  } finally {
    root.cleanup();
  }
});

test('oversized subscriptions never reserve an unrecoverable pending snapshot', async () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root.root, 'CloudDocs'), { recursive: true });
    const store = storeFor(root.root, 'writer-a');
    const first = await store.writeSubscriptions([subscription('published')]);
    const ledgerPath = store.status().revisionLedgerPath;
    const before = await fs.promises.readFile(ledgerPath, 'utf8');
    const oversized = { ...subscription('oversized'), planName: '界'.repeat(Math.ceil((MAX_ICLOUD_DOCUMENT_BYTES + 1) / 3)) };
    assert.ok(Buffer.byteLength(JSON.stringify(oversized), 'utf8') > MAX_ICLOUD_DOCUMENT_BYTES);
    await assert.rejects(
      () => store.writeSubscriptions([oversized], { baseRevision: first.revisionToken }),
      { code: 'document_too_large' }
    );
    assert.equal(await fs.promises.readFile(ledgerPath, 'utf8'), before);
    const restarted = storeFor(root.root, 'writer-a');
    const discovered = await restarted.discoverSubscriptions();
    assert.equal(discovered.revisionToken, first.revisionToken);
    assert.deepEqual(discovered.errors, []);
    const next = await restarted.writeSubscriptions([subscription('next')], { baseRevision: first.revisionToken });
    assert.equal(next.written.revision.counter, first.written.revision.counter + 1);
  } finally {
    root.cleanup();
  }
});

test('an interrupted subscription publication with a legacy counter cannot make an older writer a safe base', async () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root.root, 'CloudDocs'), { recursive: true });
    const older = storeFor(root.root, 'writer-b');
    const initial = await older.writeSubscriptions([subscription('old')]);
    const interrupted = createIcloudSyncStore({
      platform: 'darwin', home: root.root, cloudDocsRoot: path.join(root.root, 'CloudDocs'), writerId: 'writer-a',
      fsApi: {
        ...fs.promises,
        rename: async (from, to) => {
          if (path.dirname(to).endsWith('subscriptions')) {
            const error = Object.assign(new Error('interrupted'), { code: 'EIO' });
            throw error;
          }
          return fs.promises.rename(from, to);
        }
      }
    });
    await assert.rejects(
      () => interrupted.writeSubscriptions([subscription('new')], { baseRevision: initial.revisionToken }),
      { code: 'EIO' }
    );
    await interrupted.close();
    // Simulate a crash before the failure handler could clear the pending
    // marker: the file may have been published even if it is invisible now.
    const ledgerPath = interrupted.status().revisionLedgerPath;
    const ledger = JSON.parse(await fs.promises.readFile(ledgerPath, 'utf8'));
    ledger.pendingSubscriptionCounter = ledger.subscriptionCounter;
    delete ledger.pendingSubscriptionDocument;
    await fs.promises.writeFile(ledgerPath, JSON.stringify(ledger));
    const restarted = storeFor(root.root, 'writer-a');
    const result = await restarted.discoverSubscriptions();
    assert.equal(result.winner, null);
    assert.ok(result.errors.length);
    await assert.rejects(
      () => restarted.writeSubscriptions([subscription('overwritten')], { baseRevision: initial.revisionToken }),
      { code: 'subscription_discovery_incomplete' }
    );
  } finally {
    root.cleanup();
  }
});

test('a snapshot from a build before plan history is read but never outranks a current one', async () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root.root, 'CloudDocs'), { recursive: true });
    const legacyWrite = (writerId, counter, subscriptions) => atomicWriteJson(
      fs.promises,
      path.join(storeFor(root.root, 'reader').status().subscriptionsRoot, writerFilenameForId(writerId)),
      { schemaVersion: 1, kind: 'subscriptions', writerId, revision: { counter, writerId }, updatedAt: '2026-09-06T10:00:00.000Z', subscriptions }
    );
    fs.mkdirSync(storeFor(root.root, 'reader').status().subscriptionsRoot, { recursive: true });
    // What an older build left behind is still this list until a current build writes.
    await legacyWrite('old-mac', 3, [subscription('kept')]);
    const current = storeFor(root.root, 'new-mac');
    const before = await current.discoverSubscriptions();
    assert.equal(before.winner.subscriptions[0].id, 'kept');
    await current.writeSubscriptions([subscription('migrated')], { baseRevision: before.revisionToken });
    const written = JSON.parse(await fs.promises.readFile(path.join(current.status().subscriptionsRoot, writerFilenameForId('new-mac'))));
    assert.equal(written.schemaVersion, 2);
    // An older build cannot read that snapshot, so it refuses to write; one that
    // wrote anyway, whatever its counter, would not replace the current list.
    await legacyWrite('old-mac', 99, [subscription('stripped')]);
    const after = await current.discoverSubscriptions();
    assert.equal(after.winner.subscriptions[0].id, 'migrated');
  } finally {
    root.cleanup();
  }
});

test('a version 1 snapshot cannot stand in for this writer when its own is out of sight', async () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root.root, 'CloudDocs'), { recursive: true });
    const first = storeFor(root.root, 'writer-a');
    await first.writeSubscriptions([subscription('current')]);
    const subscriptionsRoot = first.status().subscriptionsRoot;
    await first.close();
    // An older build on another Mac, which could not see that snapshot yet,
    // published a list without plan history under a far higher counter.
    await atomicWriteJson(fs.promises, path.join(subscriptionsRoot, writerFilenameForId('old-mac')), {
      schemaVersion: 1, kind: 'subscriptions', writerId: 'old-mac',
      revision: { counter: 99, writerId: 'old-mac' }, updatedAt: '2026-09-06T10:00:00.000Z', subscriptions: [subscription('stripped')]
    });
    const ownFilename = writerFilenameForId('writer-a');
    const restarted = createIcloudSyncStore({
      platform: 'darwin', home: root.root, cloudDocsRoot: path.join(root.root, 'CloudDocs'), writerId: 'writer-a',
      fsApi: {
        ...fs.promises,
        readdir: async (directory, ...args) => {
          const files = await fs.promises.readdir(directory, ...args);
          return String(directory).endsWith('subscriptions') ? files.filter((file) => file !== ownFilename) : files;
        }
      }
    });
    const discovered = await restarted.discoverSubscriptions();
    assert.equal(discovered.winner, null);
    assert.ok(discovered.errors.some((entry) => entry.category === 'subscription-snapshot-unavailable'));
    await assert.rejects(() => restarted.writeSubscriptions([subscription('stripped')]), { code: 'subscription_discovery_incomplete' });
  } finally {
    root.cleanup();
  }
});

test('a crash after reserving a subscription snapshot can publish the same edit on restart', async () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root.root, 'CloudDocs'), { recursive: true });
    const older = storeFor(root.root, 'writer-b');
    const initial = await older.writeSubscriptions([subscription('old')]);
    const writer = createIcloudSyncStore({
      platform: 'darwin', home: root.root, cloudDocsRoot: path.join(root.root, 'CloudDocs'), writerId: 'writer-a',
      fsApi: {
        ...fs.promises,
        rename: async (from, to) => {
          if (path.dirname(to).endsWith('subscriptions')) {
            throw Object.assign(new Error('interrupted'), { code: 'EIO' });
          }
          return fs.promises.rename(from, to);
        }
      }
    });
    await assert.rejects(() => writer.writeSubscriptions([subscription('new')], { baseRevision: initial.revisionToken }), { code: 'EIO' });
    const ledgerPath = writer.status().revisionLedgerPath;
    const ledger = JSON.parse(await fs.promises.readFile(ledgerPath, 'utf8'));
    ledger.pendingSubscriptionCounter = ledger.subscriptionCounter;
    ledger.pendingSubscriptionDocument = {
      schemaVersion: 2, kind: 'subscriptions', writerId: 'writer-a',
      revision: { counter: ledger.subscriptionCounter, writerId: 'writer-a' },
      updatedAt: '2026-09-06T10:21:00.000Z', subscriptions: [subscription('new')]
    };
    await fs.promises.writeFile(ledgerPath, JSON.stringify(ledger));
    await writer.close();
    const restarted = storeFor(root.root, 'writer-a');
    const recovered = await restarted.discoverSubscriptions();
    assert.equal(recovered.winner?.subscriptions[0].id, 'new');
    assert.equal(recovered.winner?.revision.counter, 2);
    const saved = JSON.parse(await fs.promises.readFile(path.join(restarted.status().subscriptionsRoot, writerFilenameForId('writer-a'))));
    assert.equal(saved.updatedAt, ledger.pendingSubscriptionDocument.updatedAt);
    assert.equal(JSON.parse(await fs.promises.readFile(ledgerPath)).pendingSubscriptionCounter, 0);
  } finally {
    root.cleanup();
  }
});

test('pending subscription recovery refuses a same-revision snapshot with different content', async () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root.root, 'CloudDocs'), { recursive: true });
    const writer = storeFor(root.root, 'writer-a');
    const published = await writer.writeSubscriptions([subscription('published')]);
    const ledgerPath = writer.status().revisionLedgerPath;
    const ledger = JSON.parse(await fs.promises.readFile(ledgerPath, 'utf8'));
    ledger.pendingSubscriptionCounter = published.written.revision.counter;
    ledger.pendingSubscriptionDocument = { ...published.written, subscriptions: [subscription('pending')] };
    await fs.promises.writeFile(ledgerPath, JSON.stringify(ledger));
    const restarted = storeFor(root.root, 'writer-a');
    const discovered = await restarted.discoverSubscriptions();
    assert.equal(discovered.winner, null);
    assert.ok(discovered.errors.some((entry) => entry.category === 'subscription-snapshot-unavailable'));
    assert.equal(JSON.parse(await fs.promises.readFile(ledgerPath)).pendingSubscriptionCounter, 1);
  } finally {
    root.cleanup();
  }
});

test('pending subscription recovery refuses an invalid visible own snapshot', async () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root.root, 'CloudDocs'), { recursive: true });
    const writer = storeFor(root.root, 'writer-a');
    const published = await writer.writeSubscriptions([subscription('published')]);
    const ledgerPath = writer.status().revisionLedgerPath;
    const ledger = JSON.parse(await fs.promises.readFile(ledgerPath, 'utf8'));
    ledger.subscriptionCounter += 1;
    ledger.pendingSubscriptionCounter = ledger.subscriptionCounter;
    ledger.pendingSubscriptionDocument = {
      ...published.written,
      revision: { counter: ledger.subscriptionCounter, writerId: 'writer-a' },
      subscriptions: [subscription('pending')]
    };
    await fs.promises.writeFile(ledgerPath, JSON.stringify(ledger));
    const snapshotPath = path.join(writer.status().subscriptionsRoot, writerFilenameForId('writer-a'));
    await fs.promises.writeFile(snapshotPath, '{invalid');
    const restarted = storeFor(root.root, 'writer-a');
    const discovered = await restarted.discoverSubscriptions();
    assert.equal(discovered.winner, null);
    assert.ok(discovered.errors.some((entry) => entry.category === 'subscription-snapshot-unavailable'));
    await assert.rejects(
      () => restarted.writeSubscriptions([subscription('replacement')], { baseRevision: published.revisionToken }),
      { code: 'subscription_discovery_incomplete' }
    );
    assert.equal(await fs.promises.readFile(snapshotPath, 'utf8'), '{invalid');
  } finally {
    root.cleanup();
  }
});

test('a subscription published before directory fsync failure remains protected after restart', async () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root.root, 'CloudDocs'), { recursive: true });
    const older = storeFor(root.root, 'writer-b');
    const initial = await older.writeSubscriptions([subscription('old')]);
    const ownFilename = writerFilenameForId('writer-a');
    let hidden = false;
    const failed = createIcloudSyncStore({
      platform: 'darwin', home: root.root, cloudDocsRoot: path.join(root.root, 'CloudDocs'), writerId: 'writer-a',
      fsApi: {
        ...fs.promises,
        readdir: async (directory, ...args) => {
          const files = await fs.promises.readdir(directory, ...args);
          return hidden && String(directory).endsWith('subscriptions')
            ? files.filter((file) => file !== ownFilename)
            : files;
        },
        open: async (target, ...args) => {
          if (String(target).endsWith('subscriptions')) {
            const error = Object.assign(new Error('directory sync failed'), { code: 'EIO' });
            throw error;
          }
          return fs.promises.open(target, ...args);
        }
      }
    });
    await assert.rejects(
      () => failed.writeSubscriptions([subscription('new')], { baseRevision: initial.revisionToken }),
      { code: 'EIO' }
    );
    const ownPath = path.join(older.status().subscriptionsRoot, ownFilename);
    assert.equal(JSON.parse(await fs.promises.readFile(ownPath, 'utf8')).revision.counter, 2);
    await failed.close();
    hidden = true;
    const restarted = createIcloudSyncStore({
      platform: 'darwin', home: root.root, cloudDocsRoot: path.join(root.root, 'CloudDocs'), writerId: 'writer-a',
      fsApi: {
        ...fs.promises,
        readdir: async (directory, ...args) => {
          const files = await fs.promises.readdir(directory, ...args);
          return String(directory).endsWith('subscriptions') ? files.filter((file) => file !== ownFilename) : files;
        }
      }
    });
    const discovered = await restarted.discoverSubscriptions();
    assert.equal(discovered.winner?.subscriptions[0].id, 'new');
    assert.equal(discovered.winner?.revision.counter, 2);
    await assert.rejects(
      () => restarted.writeSubscriptions([subscription('overwritten')], { baseRevision: initial.revisionToken }),
      { code: 'stale_write' }
    );
  } finally {
    root.cleanup();
  }
});

test('an unavailable own deletion snapshot cannot be replaced with an incomplete one after restart', async () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root.root, 'CloudDocs'), { recursive: true });
    const producer = storeFor(root.root, 'producer');
    await producer.writeDevice(device('mac-x', 42));
    await producer.writeDevice(device('mac-y', 42));
    const first = storeFor(root.root, 'deleter');
    await first.deleteDevice('mac-x');
    const deletionPath = path.join(first.status().deletionsRoot, writerFilenameForId('deleter'));
    const snapshot = await fs.promises.readFile(deletionPath, 'utf8');
    await first.close();
    await fs.promises.unlink(deletionPath);

    const restarted = storeFor(root.root, 'deleter');
    await restarted.deleteDevice('mac-y');
    const replacement = JSON.parse(await fs.promises.readFile(deletionPath, 'utf8'));
    assert.ok(replacement.revision.counter > JSON.parse(snapshot).revision.counter);
    assert.deepEqual(replacement.deletions.map((entry) => entry.targetDeviceId), ['mac-x', 'mac-y']);
    assert.deepEqual((await producer.discoverDevices()).records, []);
  } finally {
    root.cleanup();
  }
});

test('a failed deletion write preserves its target in the ledger across restart', async () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root.root, 'CloudDocs'), { recursive: true });
    const producer = storeFor(root.root, 'producer');
    await producer.writeDevice(device('mac-x'));
    await producer.writeDevice(device('mac-y'));
    const first = createIcloudSyncStore({
      platform: 'darwin', home: root.root, cloudDocsRoot: path.join(root.root, 'CloudDocs'), writerId: 'deleter',
      fsApi: {
        ...fs.promises,
        rename: async (from, to) => {
          if (path.dirname(to).endsWith('deletions')) throw Object.assign(new Error('offline'), { code: 'EIO' });
          return fs.promises.rename(from, to);
        }
      }
    });
    await assert.rejects(() => first.deleteDevice('mac-x'), { code: 'EIO' });
    await first.close();
    const restarted = storeFor(root.root, 'deleter');
    await restarted.deleteDevice('mac-y');
    const deletionPath = path.join(restarted.status().deletionsRoot, writerFilenameForId('deleter'));
    const replacement = JSON.parse(await fs.promises.readFile(deletionPath, 'utf8'));
    assert.deepEqual(replacement.deletions.map((entry) => entry.targetDeviceId), ['mac-x', 'mac-y']);
    assert.deepEqual((await producer.discoverDevices()).records, []);
  } finally {
    root.cleanup();
  }
});

test('an older revision ledger refuses to overwrite a missing deletion snapshot', async () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root.root, 'CloudDocs'), { recursive: true });
    const first = storeFor(root.root, 'deleter');
    await first.writeDevice(device('mac-x'));
    await first.deleteDevice('mac-x');
    const deletionPath = path.join(first.status().deletionsRoot, writerFilenameForId('deleter'));
    await first.close();
    const ledgerPath = first.status().revisionLedgerPath;
    const ledger = JSON.parse(await fs.promises.readFile(ledgerPath, 'utf8'));
    delete ledger.deletions;
    await fs.promises.writeFile(ledgerPath, JSON.stringify(ledger));
    await fs.promises.unlink(deletionPath);
    const restarted = storeFor(root.root, 'deleter');
    await assert.rejects(() => restarted.deleteDevice('mac-y'), { code: 'deletion_snapshot_unavailable' });
    assert.equal(fs.existsSync(deletionPath), false);
  } finally {
    root.cleanup();
  }
});

test('malformed deletion documents never hide a valid device', async () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root.root, 'CloudDocs'), { recursive: true });
    const store = storeFor(root.root, 'writer-a');
    await store.writeDevice(device('mac-a', 7));
    const deletionPath = path.join(store.status().deletionsRoot, writerFilenameForId('writer-b'));
    await fs.promises.writeFile(deletionPath, JSON.stringify({
      schemaVersion: 1,
      kind: 'device-deletions',
      writerId: 'writer-b',
      revision: { counter: 1, writerId: 'writer-b' },
      deletions: [{ targetDeviceId: 'mac-a', targetDeviceRevision: -1 }]
    }));
    const discovered = await store.discoverDevices();
    assert.equal(discovered.records.length, 1);
    assert.equal(discovered.records[0].deviceId, 'mac-a');
  } finally {
    root.cleanup();
  }
});

test('identical semantic device snapshots skip writes while meaningful changes and heartbeat advance', async () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root.root, 'CloudDocs'), { recursive: true });
    let clock = Date.parse('2026-09-06T10:00:00.000Z');
    const store = createIcloudSyncStore({
      platform: 'darwin',
      home: root.root,
      cloudDocsRoot: path.join(root.root, 'CloudDocs'),
      writerId: 'writer-a',
      staleAfterMs: 10_000,
      now: () => clock
    });
    const initial = device('mac-a', 1);
    const first = await store.writeDevice(initial);
    const target = path.join(store.status().devicesRoot, deviceFilenameForId('mac-a'));
    const firstRaw = JSON.parse(await fs.promises.readFile(target, 'utf8'));

    clock += 1_000;
    const freshnessOnly = {
      ...initial,
      updatedAt: new Date(clock).toISOString(),
      receivedAt: new Date(clock).toISOString()
    };
    const skipped = await store.writeDevice(freshnessOnly);
    const skippedRaw = JSON.parse(await fs.promises.readFile(target, 'utf8'));
    assert.equal(first.revision, 1);
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.deviceId, 'mac-a');
    assert.equal(skipped.revision, first.revision);
    assert.equal(skipped.record.deviceId, 'mac-a');
    assert.equal(skipped.record.periods.today.totalTokens, 1);
    assert.equal(skippedRaw.revision, firstRaw.revision);

    clock += 100;
    const meaningful = { ...freshnessOnly, today: { ...freshnessOnly.today, totalTokens: 2, clients: { codex: 2 } } };
    const changed = await store.writeDevice(meaningful);
    assert.equal(changed.skipped, false);
    assert.equal(changed.revision, 2);

    clock += 5_001;
    const heartbeat = {
      ...meaningful,
      updatedAt: new Date(clock).toISOString(),
      receivedAt: new Date(clock).toISOString()
    };
    const heartbeated = await store.writeDevice(heartbeat);
    assert.equal(heartbeated.skipped, false);
    assert.equal(heartbeated.revision, 3);
    assert.equal(heartbeated.record.updatedAt, heartbeat.updatedAt);
  } finally {
    root.cleanup();
  }
});

test('an unchanged device is republished when its cloud file disappears or becomes invalid', async () => {
  const fixture = makeRoot();
  try {
    const cloudDocsRoot = path.join(fixture.root, 'CloudDocs');
    fs.mkdirSync(cloudDocsRoot);
    const store = createIcloudSyncStore({ platform: 'darwin', home: fixture.root, cloudDocsRoot, staleAfterMs: 600_000 });
    const snapshot = device('mac-a', 42);
    let published = await store.writeDevice(snapshot);
    const target = path.join(store.paths().devicesRoot, deviceFilenameForId('mac-a'));
    for (const corrupt of [false, true]) {
      if (corrupt) fs.writeFileSync(target, '{}');
      else fs.unlinkSync(target);
      const replacement = await store.writeDevice(snapshot);
      assert.equal(replacement.skipped, false);
      assert.ok(replacement.revision > published.revision);
      assert.equal(JSON.parse(fs.readFileSync(target, 'utf8')).revision, replacement.revision);
      published = replacement;
    }
  } finally {
    fixture.cleanup();
  }
});

test('iCloud device write and read preserve the normalized multi-account signal', async () => {
  const root = makeRoot();
  const writer = storeFor(root.root, 'multi-writer');
  const reader = storeFor(root.root, 'multi-reader');
  try {
    fs.mkdirSync(path.join(root.root, 'CloudDocs'), { recursive: true });
    const record = device('multi-device');
    record.limits = { multiAccountProviders: ['deepseek', 'unknown', 'deepseek'], providers: [] };
    await writer.writeDevice(record);
    const discovered = await reader.discoverDevices();
    assert.deepEqual(discovered.records[0].limits.multiAccountProviders, ['deepseek']);
  } finally {
    await writer.close();
    await reader.close();
    root.cleanup();
  }
});

test('iCloud selected range pages are bound to the visible device revision', async (t) => {
  const root = makeRoot();
  t.after(root.cleanup);
  fs.mkdirSync(path.join(root.root, 'CloudDocs'), { recursive: true });
  const first = storeFor(root.root, 'writer-a');
  const second = storeFor(root.root, 'writer-b');
  const record = {
    ...device('mac-a'),
    periodWindows: { today: { key: '2026-09-06', endsAt: '2026-09-07T00:00:00.000Z' }, timeZone: 'UTC' },
    nativeRangeWindows: { yesterday: { start: '2026-09-05', end: '2026-09-05' } },
    nativeRanges: { yesterday: { totalTokens: 10, sessions: { 'claude:s': {
      client: 'claude', sessionId: 's', totalTokens: 10, title: 'local only', projectLabel: 'Project'
    } } } }
  };
  const firstWrite = await first.writeDevice(record);
  await second.discoverDevices();
  const window = record.nativeRangeWindows.yesterday;
  assert.deepEqual(second.fixedRangeRevisions(), { 'mac-a': String(firstWrite.revision) });
  const initial = await second.readFixedRange('mac-a', 'yesterday', window, String(firstWrite.revision));
  assert.equal(initial.totalTokens, 10);
  assert.equal(initial.sessions['claude:s'].title, '');
  assert.equal(initial.projects.project.tokens, 10);

  const secondWrite = await first.writeDevice({
    ...record, nativeRanges: { yesterday: { totalTokens: 20, sessions: {} } }
  });
  assert.ok(secondWrite.revision > firstWrite.revision);
  assert.equal((await second.readFixedRange('mac-a', 'yesterday', window, String(firstWrite.revision))).totalTokens, 10);
  await second.discoverDevices();
  assert.equal(await second.readFixedRange('mac-a', 'yesterday', window, String(firstWrite.revision)), null);
  assert.equal((await second.readFixedRange('mac-a', 'yesterday', window, String(secondWrite.revision))).totalTokens, 20);
  await second.deleteDevice('mac-a');
  assert.equal(await second.readFixedRange('mac-a', 'yesterday', window, String(secondWrite.revision)), null);
  assert.deepEqual(second.fixedRangeRevisions(), {});
});

test('iCloud migrates legacy ranges and reuses unchanged pages across revisions and restarts', async (t) => {
  const fixture = makeRoot();
  t.after(fixture.cleanup);
  const cloudDocsRoot = path.join(fixture.root, 'CloudDocs');
  fs.mkdirSync(cloudDocsRoot);
  const makeRecord = tokens => ({
    ...device('mac-a', tokens),
    periodWindows: { today: { key: '2026-09-06', endsAt: '2026-09-07T00:00:00.000Z' }, timeZone: 'UTC' },
    nativeRangeWindows: {
      yesterday: { start: '2026-09-05', end: '2026-09-05' },
      last7: { start: '2026-08-31', end: '2026-09-06' }
    },
    nativeRanges: {
      yesterday: { totalTokens: 10, sessions: { 'codex:past': { client: 'codex', sessionId: 'past', totalTokens: 10 } } },
      last7: { totalTokens: tokens + 10, sessions: { 'codex:live': { client: 'codex', sessionId: 'live', totalTokens: tokens } } }
    }
  });
  const first = storeFor(fixture.root, 'writer');
  const { nativeRanges, nativeRangeWindows, ...record } = makeRecord(1);
  const legacy = await first.writeDevice(record);
  const { devicesRoot, fixedRangesRoot } = first.paths();
  const filename = deviceFilenameForId(record.deviceId);
  const target = path.join(devicesRoot, filename);
  const indexPath = revision => path.join(fixedRangesRoot, `${filename.slice(0, -5)}-${revision}-index.json`);
  const contentPath = hash => path.join(fixedRangesRoot, `${filename.slice(0, -5)}-sha256-${hash}.json`);
  const indexFor = revision => JSON.parse(fs.readFileSync(indexPath(revision), 'utf8'));
  const legacyDoc = JSON.parse(fs.readFileSync(target, 'utf8'));
  const { ranges, pages } = encodeFixedRangeSnapshot({ nativeRanges, nativeRangeWindows }, { maxPageBytes: FIXED_RANGE_PAGE_BYTES });
  fs.mkdirSync(fixedRangesRoot, { recursive: true });
  const bound = { deviceId: record.deviceId, revision: legacy.revision };
  fs.writeFileSync(indexPath(legacy.revision), JSON.stringify({ ...bound, ranges, totalPages: pages.length }));
  for (const [i, rows] of pages.entries()) {
    fs.writeFileSync(path.join(fixedRangesRoot, `${filename.slice(0, -5)}-${legacy.revision}-${i}.json`), JSON.stringify({ ...bound, rows }));
  }
  fs.writeFileSync(target, JSON.stringify({ ...legacyDoc, fixedRanges: true }));
  await first.close();

  const reader = storeFor(fixture.root, 'reader');
  t.after(() => reader.close());
  await reader.discoverDevices();
  const readLast7 = revision => reader.readFixedRange(record.deviceId, 'last7', nativeRangeWindows.last7, String(revision));
  assert.equal((await readLast7(legacy.revision)).totalTokens, 11);

  const writer = storeFor(fixture.root, 'writer');
  const migrated = await writer.writeDevice(makeRecord(2));
  const migratedIndex = indexFor(migrated.revision);
  const migratedDoc = JSON.parse(fs.readFileSync(target, 'utf8'));
  assert.equal(migratedDoc.schemaVersion, legacyDoc.schemaVersion);
  assert.equal(migratedDoc.fixedRanges, 'content-v1');
  assert.equal(fs.existsSync(indexPath(legacy.revision)), true);
  const unchangedPath = contentPath(migratedIndex.pageHashes[0]);
  const unchangedStat = fs.statSync(unchangedPath);
  await writer.close();

  const restarted = storeFor(fixture.root, 'writer');
  t.after(() => restarted.close());
  const changed = await restarted.writeDevice(makeRecord(3));
  const changedIndex = indexFor(changed.revision);
  assert.equal(changedIndex.pageHashes[0], migratedIndex.pageHashes[0]);
  assert.notEqual(changedIndex.pageHashes[1], migratedIndex.pageHashes[1]);
  assert.equal(fs.statSync(unchangedPath).ino, unchangedStat.ino);
  assert.equal(fs.statSync(unchangedPath).mtimeMs, unchangedStat.mtimeMs);
  assert.equal(fs.existsSync(indexPath(legacy.revision)), false);
  assert.equal(fs.existsSync(contentPath(migratedIndex.pageHashes[1])), true, 'previous revision remains readable');

  await reader.discoverDevices();
  const changedPath = contentPath(changedIndex.pageHashes[1]);
  const changedPage = fs.readFileSync(changedPath);
  fs.renameSync(changedPath, `${changedPath}.waiting`);
  assert.equal(await readLast7(changed.revision), null);
  fs.writeFileSync(changedPath, fs.readFileSync(contentPath(migratedIndex.pageHashes[1])));
  assert.equal(await readLast7(changed.revision), null, 'different content under the correct filename is rejected');
  fs.writeFileSync(changedPath, changedPage);
  assert.equal((await readLast7(changed.revision)).totalTokens, 13);

  // Keep shared pages when the previous manifest is temporarily unavailable.
  fs.unlinkSync(indexPath(changed.revision));
  const next = await restarted.writeDevice(makeRecord(4));
  assert.equal(fs.existsSync(changedPath), true);
  assert.equal(fs.existsSync(unchangedPath), true);
  await restarted.writeDevice(makeRecord(5));
  assert.equal(fs.existsSync(indexPath(next.revision)), true);
  assert.equal(fs.existsSync(changedPath), false);
  assert.equal(fs.existsSync(unchangedPath), true);
});

test('an interrupted iCloud range publication leaves the previous device revision readable', async (t) => {
  const root = makeRoot();
  t.after(root.cleanup);
  const cloudDocsRoot = path.join(root.root, 'CloudDocs');
  fs.mkdirSync(cloudDocsRoot, { recursive: true });
  let rejectDeviceWrite = false;
  let rejectRangeIndex = false;
  const first = createIcloudSyncStore({
    platform: 'darwin', home: root.root, cloudDocsRoot, writerId: 'writer-a',
    fsApi: {
      ...fs.promises,
      rename(from, to) {
        if (rejectRangeIndex && to.endsWith('-index.json')) throw new Error('range index write interrupted');
        if (rejectDeviceWrite && path.dirname(to).endsWith(path.sep + 'devices')) throw new Error('device write interrupted');
        return fs.promises.rename(from, to);
      }
    }
  });
  const second = storeFor(root.root, 'writer-b');
  const makeRecord = totalTokens => ({
    ...device('mac-a'),
    periodWindows: { today: { key: '2026-09-06', endsAt: '2026-09-07T00:00:00.000Z' }, timeZone: 'UTC' },
    nativeRangeWindows: { yesterday: { start: '2026-09-05', end: '2026-09-05' } },
    nativeRanges: { yesterday: { totalTokens, sessions: { 'claude:s': {
      client: 'claude', sessionId: 's', totalTokens, projectLabel: 'Project'
    } } } }
  });
  const rangeFiles = () => fs.readdirSync(path.join(cloudDocsRoot, 'Token Monitor', 'sync-v1', 'fixed-ranges')).sort();
  const indexes = () => rangeFiles().filter(name => name.endsWith('-index.json'));
  rejectRangeIndex = true;
  const partial = await first.writeDevice(makeRecord(5));
  assert.equal(partial.fixedRanges, false);
  assert.deepEqual(indexes(), []);
  const [orphan] = rangeFiles();
  assert.match(orphan, /-sha256-/);
  rejectRangeIndex = false;

  const record = makeRecord(10);
  const written = await first.writeDevice(record);
  const revision = String(written.revision);
  const range = record.nativeRangeWindows.yesterday;
  await second.discoverDevices();
  const publishedFiles = rangeFiles();
  const publishedIndexes = indexes();
  assert.ok(!publishedFiles.includes(orphan));
  rejectDeviceWrite = true;
  await assert.rejects(first.writeDevice(makeRecord(20)), /device write interrupted/);
  assert.deepEqual(indexes(), publishedIndexes);
  assert.ok(publishedFiles.every(file => rangeFiles().includes(file)));
  const failedPage = rangeFiles().find(file => !publishedFiles.includes(file));
  assert.match(failedPage, /-sha256-/);
  assert.deepEqual(second.fixedRangeRevisions(), { 'mac-a': revision });
  const retained = await second.readFixedRange('mac-a', 'yesterday', range, revision);
  assert.equal(retained.totalTokens, 10);
  assert.equal(retained.sessions['claude:s'].totalTokens, 10);
  assert.equal(retained.projects.project.tokens, 10);
  rejectDeviceWrite = false;
  const retried = await first.writeDevice(makeRecord(30));
  assert.ok(!rangeFiles().includes(failedPage));
  await second.discoverDevices();
  assert.equal((await second.readFixedRange('mac-a', 'yesterday', range, String(retried.revision))).totalTokens, 30);
});
