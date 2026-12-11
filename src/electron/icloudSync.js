'use strict';

// iCloud Drive is deliberately a small, file-backed adapter at the Electron
// boundary. It has no bearing on the Hub protocol or the portable usage core:
// each writer owns one file, and readers reduce the valid files locally.
const crypto = require('node:crypto');
const fsConstants = require('node:fs').constants;
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { TextEncoder } = require('node:util');

const { MAX_JSON_BODY_BYTES } = require('../shared/http');
const { staleAfterMsForSyncUpload } = require('../shared/syncUploadInterval');
const { normalizeDeviceRecord } = require('../shared/usage');
const { syncPayload } = require('../shared/syncPayload');
const {
  FIXED_RANGE_PAGE_BYTES, encodeFixedRangeSnapshot, admitFixedRangeIndex,
  admitFixedRangePage, decodeFixedRangePeriod, rangesMatchDeviceDay
} = require('../shared/fixedRangeSync');
const {
  hasCustomSubscriptionIcons,
  normalizeSubscription,
  normalizeSubscriptions
} = require('../shared/subscriptionDisplay');

const ICLOUD_SCHEMA_VERSION = 1;
// Subscription snapshots carry plan history, explicit unbinding, custom
// services and credited top-ups from version 2. A build that predates them
// cannot read such a snapshot, and refuses to write while one is unreadable, so
// it cannot publish a list without them; version 1 snapshots are still read, and
// any version 2 snapshot outranks them.
const SUBSCRIPTION_SCHEMA_VERSION = 2;
const SUBSCRIPTION_ICON_SCHEMA_VERSION = 3;
const ICLOUD_SYNC_DIR = 'Token Monitor';
const ICLOUD_SYNC_VERSION_DIR = 'sync-v1';
const CONTENT_FIXED_RANGES = 'content-v1';
const FIXED_RANGE_HASH_RE = /^[a-f0-9]{64}$/;
const MAX_FIXED_RANGE_FILE_BYTES = FIXED_RANGE_PAGE_BYTES + 2048;
const DEVICE_FILE_RE = /^device-([a-f0-9]{64})\.json$/;
const WRITER_FILE_RE = /^writer-([a-f0-9]{64})\.json$/;
const MAX_DEVICE_ID_LENGTH = 512;
const MAX_WRITER_ID_LENGTH = 512;

// The sync payload is already reduced below the Hub request limit. Keeping
// the document cap at that limit leaves room for the device envelope and
// avoids making a valid Hub payload impossible to persist here.
const MAX_ICLOUD_DOCUMENT_BYTES = MAX_JSON_BODY_BYTES;
// The local ledger may also hold one pending subscription snapshot for recovery.
const MAX_REVISION_LEDGER_BYTES = 2 * MAX_JSON_BODY_BYTES;
const MAX_DELETIONS_PER_WRITER = 512;
const DEFAULT_STALE_AFTER_MS = 10 * 60 * 1000;
const REVISION_LEDGER_SCHEMA_VERSION = 1;

function resolveFsApi(fsApi) {
  if (fsApi && typeof fsApi.lstat === 'function' && typeof fsApi.open === 'function') return fsApi;
  if (fsApi?.promises && typeof fsApi.promises.lstat === 'function') return fsApi.promises;
  return fs;
}

function nowIso(now = () => Date.now()) {
  return new Date(now()).toISOString();
}

function cleanId(value, maxLength) {
  const id = String(value === null || value === undefined ? '' : value).trim();
  if (!id || id.length > maxLength || /[\u0000-\u001f\u007f/\\]/.test(id)) return '';
  return id;
}

function idHash(value) {
  // This is a deterministic filename digest for validated device/writer
  // identifiers, not password or credential storage.
  return crypto.createHash('sha256').update(new TextEncoder().encode(String(value))).digest('hex');
}

function deviceFilenameForId(deviceId) {
  const id = cleanId(deviceId, MAX_DEVICE_ID_LENGTH);
  if (!id) return null;
  return `device-${idHash(id)}.json`;
}

function writerFilenameForId(writerId) {
  const id = cleanId(writerId, MAX_WRITER_ID_LENGTH);
  if (!id) return null;
  return `writer-${idHash(id)}.json`;
}

function isKnownDeviceFilename(filename) {
  return DEVICE_FILE_RE.test(String(filename || ''));
}

function isKnownWriterFilename(filename) {
  return WRITER_FILE_RE.test(String(filename || ''));
}

function defaultCloudDocsRoot(home = os.homedir()) {
  return path.join(home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs');
}

function defaultRevisionLedgerPath(home, writerId) {
  return path.join(
    home,
    'Library',
    'Application Support',
    'Token Monitor',
    `icloud-revisions-${idHash(writerId)}.json`
  );
}

function safePathForDisplay(root, home = os.homedir()) {
  const value = String(root || '');
  const homePrefix = `${path.resolve(home)}${path.sep}`;
  const resolved = path.resolve(value);
  if (resolved === path.resolve(home)) return '~';
  if (resolved.startsWith(homePrefix)) return `~/${resolved.slice(homePrefix.length).replaceAll(path.sep, '/')}`;
  // A caller may inject a temporary root in tests. Returning a stable redacted
  // marker keeps diagnostics useful without leaking a username or full path.
  return '[redacted]/Token Monitor/sync-v1';
}

function pathLayout({ platform = process.platform, home = os.homedir(), cloudDocsRoot } = {}) {
  const root = path.resolve(cloudDocsRoot || defaultCloudDocsRoot(home));
  const syncRoot = path.join(root, ICLOUD_SYNC_DIR, ICLOUD_SYNC_VERSION_DIR);
  const devicesRoot = path.join(syncRoot, 'devices');
  const subscriptionsRoot = path.join(syncRoot, 'subscriptions');
  const deletionsRoot = path.join(syncRoot, 'deletions');
  return {
    supported: platform === 'darwin',
    available: false,
    status: platform === 'darwin' ? 'waiting' : 'unsupported',
    reason: platform === 'darwin' ? 'icloud-drive-not-found' : 'unsupported-platform',
    cloudDocsRoot: root,
    syncRoot,
    devicesRoot,
    fixedRangesRoot: path.join(syncRoot, 'fixed-ranges'),
    subscriptionsRoot,
    deletionsRoot,
    displayRoot: safePathForDisplay(syncRoot, home)
  };
}

async function pathState({ platform = process.platform, home = os.homedir(), cloudDocsRoot, fsApi = fs } = {}) {
  const api = resolveFsApi(fsApi);
  const base = pathLayout({ platform, home, cloudDocsRoot });
  if (!base.supported) return base;
  try {
    const stat = await api.lstat(base.cloudDocsRoot);
    if (!stat.isDirectory()) {
      return { ...base, status: 'error', reason: 'icloud-root-not-directory' };
    }
    let syncAvailable = false;
    try {
      syncAvailable = (await api.lstat(base.syncRoot)).isDirectory();
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        return { ...base, available: true, status: 'error', reason: 'icloud-sync-root-unreadable' };
      }
    }
    return {
      ...base,
      available: true,
      status: syncAvailable ? 'available' : 'initializing',
      reason: ''
    };
  } catch (error) {
    if (error?.code === 'ENOENT') return base;
    return { ...base, status: 'error', reason: 'icloud-root-unreadable', error };
  }
}

async function ensureDirectory(fsApi, target) {
  await fsApi.mkdir(target, { recursive: true });
}

async function ensureSyncDirectories(paths, fsApi = fs) {
  if (!paths.supported || !paths.available) return paths;
  await ensureDirectory(fsApi, paths.syncRoot);
  await ensureDirectory(fsApi, paths.devicesRoot);
  await ensureDirectory(fsApi, paths.subscriptionsRoot);
  await ensureDirectory(fsApi, paths.deletionsRoot);
  return { ...paths, status: 'available', reason: '' };
}

function readOpenFlags(platform = process.platform, hostPlatform = process.platform) {
  const noFollow = fsConstants.O_NOFOLLOW;
  if (platform === 'darwin' && hostPlatform === 'darwin' && typeof noFollow !== 'number') {
    const error = new Error('iCloud file reads require O_NOFOLLOW on macOS');
    error.code = 'symlink-not-allowed';
    throw error;
  }
  return Number(fsConstants.O_RDONLY || 0) | (typeof noFollow === 'number' ? noFollow : 0);
}

function readErrorReason(error) {
  if (error?.code === 'ENOENT') return 'missing';
  if (error?.code === 'ELOOP' || error?.code === 'EMLINK') return 'symlink-not-allowed';
  return 'read-failed';
}

async function readJsonFile(
  fsApi,
  target,
  maxBytes = MAX_ICLOUD_DOCUMENT_BYTES,
  platform = process.platform,
  hostPlatform = process.platform
) {
  let handle;
  try {
    handle = await fsApi.open(target, readOpenFlags(platform, hostPlatform));
  } catch (error) {
    return {
      ok: false,
      reason: readErrorReason(error),
      error
    };
  }
  try {
    if (typeof handle.stat !== 'function' || typeof handle.readFile !== 'function') {
      return { ok: false, reason: 'read-failed' };
    }
    let stat;
    try {
      stat = await handle.stat();
    } catch (error) {
      return { ok: false, reason: readErrorReason(error), error };
    }
    if (!stat?.isFile?.()) return { ok: false, reason: 'not-regular-file' };
    if (Number.isFinite(stat.size) && stat.size > maxBytes) {
      return { ok: false, reason: 'document-too-large', size: stat.size };
    }
    let body;
    try {
      body = await handle.readFile('utf8');
    } catch (error) {
      return { ok: false, reason: readErrorReason(error), error };
    }
    // The stat is on the same open handle as the read. This second bound still
    // protects against filesystems whose reported size is stale or incomplete.
    const bytes = Buffer.byteLength(body, 'utf8');
    if (bytes > maxBytes) return { ok: false, reason: 'document-too-large', size: bytes };
    return { ok: true, value: JSON.parse(body) };
  } catch (error) {
    return { ok: false, reason: 'invalid-json', error };
  } finally {
    try { await handle.close(); } catch (_) { /* best effort after the result */ }
  }
}

function unsupportedDirectorySync(error) {
  return ['EISDIR', 'EINVAL', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM'].includes(String(error?.code || ''));
}

async function syncDirectory(
  fsApi,
  directory,
  _platform = process.platform,
  hostPlatform = process.platform
) {
  let handle;
  try {
    handle = await fsApi.open(directory, 'r');
    if (typeof handle.sync !== 'function') {
      const error = new Error('directory fsync is unavailable');
      error.code = 'ENOSYS';
      throw error;
    }
    await handle.sync();
    return { durable: true };
  } catch (error) {
    // The logical product platform may be injected as darwin in a test running
    // on Windows. Downgrade only when the actual filesystem host lacks the
    // primitive; a real macOS host must still report a directory fsync failure.
    if (hostPlatform !== 'darwin' && unsupportedDirectorySync(error)) return { durable: false, degraded: true };
    throw error;
  } finally {
    try { await handle?.close(); } catch (_) { /* best effort after the result */ }
  }
}

function documentTooLargeError(bytes, maxBytes) {
  const error = new Error(`iCloud document exceeds ${maxBytes} bytes`);
  error.code = 'document_too_large';
  error.bytes = bytes;
  error.maxBytes = maxBytes;
  return error;
}

function boundedJsonBody(value, maxBytes) {
  const body = `${JSON.stringify(value)}\n`;
  const bytes = Buffer.byteLength(body, 'utf8');
  if (bytes > maxBytes) throw documentTooLargeError(bytes, maxBytes);
  return body;
}

async function atomicWriteJson(fsApi, target, value, options = {}) {
  const api = resolveFsApi(fsApi);
  const platform = options.platform || process.platform;
  const hostPlatform = options.hostPlatform || process.platform;
  const maxBytes = Number.isFinite(options.maxBytes) ? options.maxBytes : MAX_ICLOUD_DOCUMENT_BYTES;
  const body = boundedJsonBody(value, maxBytes);

  const directory = path.dirname(target);
  await ensureDirectory(api, directory);
  const temp = path.join(
    directory,
    `.${path.basename(target)}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`
  );
  let handle = null;
  let renamed = false;
  try {
    handle = await api.open(temp, 'wx', 0o600);
    await handle.writeFile(body, 'utf8');
    if (typeof handle.sync !== 'function') {
      const error = new Error('file fsync is unavailable');
      error.code = 'ENOSYS';
      throw error;
    }
    await handle.sync();
    await handle.close();
    handle = null;
    if (typeof api.chmod === 'function') await api.chmod(temp, 0o600);
    await api.rename(temp, target);
    renamed = true;
    await syncDirectory(api, directory, platform, hostPlatform);
  } catch (error) {
    try { await handle?.close(); } catch (_) { /* best effort */ }
    if (renamed) error.atomicWriteRenamed = true;
    if (!renamed) {
      try { await api.unlink(temp); } catch (_) { /* best effort */ }
    }
    throw error;
  }
}

function sensitiveKey(key) {
  return /(?:cookie|password|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|credential|private[_-]?key)/i.test(String(key));
}

function stripSensitive(value) {
  if (Array.isArray(value)) return value.map(stripSensitive);
  if (!value || typeof value !== 'object') return value;
  const output = {};
  for (const [key, child] of Object.entries(value)) {
    if (sensitiveKey(key)) continue;
    output[key] = stripSensitive(child);
  }
  return output;
}

function toWireRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  const normalized = normalizeDeviceRecord(record);
  const summary = {
    ...normalized,
    today: normalized.periods.today,
    month: normalized.periods.month,
    allTime: normalized.periods.allTime
  };
  delete summary.periods;
  return stripSensitive(syncPayload(summary));
}

function validDeviceDocument(document, expectedFilename) {
  if (!document || typeof document !== 'object' || Array.isArray(document)) return null;
  if (document.schemaVersion !== ICLOUD_SCHEMA_VERSION || document.kind !== 'device') return null;
  const deviceId = cleanId(document.deviceId, MAX_DEVICE_ID_LENGTH);
  if (!deviceId || deviceFilenameForId(deviceId) !== expectedFilename) return null;
  const revision = Number(document.revision);
  if (!Number.isSafeInteger(revision) || revision < 1) return null;
  if (!document.record || typeof document.record !== 'object' || Array.isArray(document.record)) return null;
  // Re-apply the boundary scrub on reads as well as writes. A manually placed
  // or older file must not be able to smuggle a credential-shaped field into
  // the in-process aggregate merely because it passed JSON parsing.
  let record;
  try { record = normalizeDeviceRecord(stripSensitive(document.record)); } catch (_) { return null; }
  if (record.deviceId !== deviceId) return null;
  return {
    schemaVersion: ICLOUD_SCHEMA_VERSION,
    kind: 'device',
    deviceId,
    revision,
    updatedAt: String(document.updatedAt || record.updatedAt || ''),
    fixedRanges: document.fixedRanges === true || document.fixedRanges === CONTENT_FIXED_RANGES,
    contentFixedRanges: document.fixedRanges === CONTENT_FIXED_RANGES,
    record
  };
}

function revisionToken(revision) {
  if (!revision || !Number.isSafeInteger(Number(revision.counter)) || revision.counter < 1 || !revision.writerId) return '';
  return `${Number(revision.counter)}:${revision.writerId}`;
}

function compareSubscriptionDocuments(left, right) {
  return (Number(left?.schemaVersion) - Number(right?.schemaVersion))
    || compareSubscriptionRevision(left?.revision, right?.revision);
}

function compareSubscriptionRevision(left, right) {
  const counterDiff = Number(left?.counter || 0) - Number(right?.counter || 0);
  if (counterDiff) return counterDiff;
  const leftWriter = String(left?.writerId || '');
  const rightWriter = String(right?.writerId || '');
  return leftWriter < rightWriter ? -1 : leftWriter > rightWriter ? 1 : 0;
}

function validSubscriptionDocument(document, expectedFilename) {
  if (!document || typeof document !== 'object' || Array.isArray(document)) return null;
  const schemaVersion = document.schemaVersion;
  if (![ICLOUD_SCHEMA_VERSION, SUBSCRIPTION_SCHEMA_VERSION, SUBSCRIPTION_ICON_SCHEMA_VERSION].includes(schemaVersion)
    || document.kind !== 'subscriptions') return null;
  const writerId = cleanId(document.writerId, MAX_WRITER_ID_LENGTH);
  if (!writerId || writerFilenameForId(writerId) !== expectedFilename) return null;
  const counter = Number(document.revision?.counter);
  if (!Number.isSafeInteger(counter) || counter < 1) return null;
  if (String(document.revision?.writerId || '') !== writerId) return null;
  if (typeof document.updatedAt !== 'string' || !document.updatedAt.trim()) return null;
  if (!Array.isArray(document.subscriptions)) return null;
  const normalized = [];
  const seen = new Set();
  for (const entry of document.subscriptions) {
    if (!entry || typeof entry !== 'object' || !cleanId(entry.id, 512)) return null;
    const subscription = normalizeSubscription(entry);
    if (!subscription || seen.has(subscription.id)) return null;
    seen.add(subscription.id);
    normalized.push(subscription);
  }
  return {
    schemaVersion,
    kind: 'subscriptions',
    writerId,
    revision: { counter, writerId },
    updatedAt: document.updatedAt,
    subscriptions: normalizeSubscriptions(normalized)
  };
}

function validDeletionTargets(entries) {
  if (!Array.isArray(entries) || entries.length > MAX_DELETIONS_PER_WRITER) return null;
  const seen = new Set();
  const deletions = [];
  for (const entry of entries) {
    const targetDeviceId = cleanId(entry?.targetDeviceId, MAX_DEVICE_ID_LENGTH);
    const targetDeviceRevision = Number(entry?.targetDeviceRevision);
    if (
      !targetDeviceId
      || !Number.isSafeInteger(targetDeviceRevision)
      || targetDeviceRevision < 0
      || seen.has(targetDeviceId)
    ) return null;
    seen.add(targetDeviceId);
    deletions.push({ targetDeviceId, targetDeviceRevision });
  }
  return deletions.sort((left, right) => left.targetDeviceId.localeCompare(right.targetDeviceId));
}

function validDeletionDocument(document, expectedFilename) {
  if (!document || typeof document !== 'object' || Array.isArray(document)) return null;
  if (document.schemaVersion !== ICLOUD_SCHEMA_VERSION || document.kind !== 'device-deletions') return null;
  const writerId = cleanId(document.writerId, MAX_WRITER_ID_LENGTH);
  if (!writerId || writerFilenameForId(writerId) !== expectedFilename) return null;
  const counter = Number(document.revision?.counter);
  if (!Number.isSafeInteger(counter) || counter < 1) return null;
  if (String(document.revision?.writerId || '') !== writerId) return null;
  const deletions = validDeletionTargets(document.deletions);
  if (!deletions) return null;
  return {
    schemaVersion: ICLOUD_SCHEMA_VERSION,
    kind: 'device-deletions',
    writerId,
    revision: { counter, writerId },
    updatedAt: typeof document.updatedAt === 'string' ? document.updatedAt : '',
    deletions
  };
}

function emptyRevisionLedger() {
  return {
    schemaVersion: REVISION_LEDGER_SCHEMA_VERSION,
    kind: 'icloud-revision-ledger',
    devices: Object.create(null),
    subscriptionCounter: 0,
    publishedSubscriptionCounter: 0,
    publishedSubscriptionSchema: SUBSCRIPTION_SCHEMA_VERSION,
    observedIconSubscriptionRevision: null,
    pendingSubscriptionCounter: 0,
    pendingSubscriptionDocument: null,
    deletionCounter: 0,
    deletions: []
  };
}

function validRevisionLedger(document) {
  if (!document || typeof document !== 'object' || Array.isArray(document)) return null;
  if (document.schemaVersion !== REVISION_LEDGER_SCHEMA_VERSION || document.kind !== 'icloud-revision-ledger') return null;
  if (!document.devices || typeof document.devices !== 'object' || Array.isArray(document.devices)) return null;
  const devices = Object.create(null);
  const entries = Object.entries(document.devices);
  if (entries.length > MAX_DELETIONS_PER_WRITER) return null;
  for (const [deviceId, revision] of entries) {
    if (!cleanId(deviceId, MAX_DEVICE_ID_LENGTH)) return null;
    const numeric = Number(revision);
    if (!Number.isSafeInteger(numeric) || numeric < 0) return null;
    devices[deviceId] = numeric;
  }
  const subscriptionCounter = Number(document.subscriptionCounter || 0);
  const publishedSubscriptionCounter = Number(document.publishedSubscriptionCounter || 0);
  const publishedSubscriptionSchema = document.publishedSubscriptionSchema ?? SUBSCRIPTION_SCHEMA_VERSION;
  const observedIconSubscriptionRevision = document.observedIconSubscriptionRevision ?? null;
  const pendingSubscriptionCounter = Number(document.pendingSubscriptionCounter || 0);
  const pendingSubscriptionDocument = document.pendingSubscriptionDocument ?? null;
  const deletionCounter = Number(document.deletionCounter || 0);
  if (
    !Number.isSafeInteger(subscriptionCounter) || subscriptionCounter < 0
    || !Number.isSafeInteger(publishedSubscriptionCounter) || publishedSubscriptionCounter < 0
    || publishedSubscriptionCounter > subscriptionCounter
    || ![SUBSCRIPTION_SCHEMA_VERSION, SUBSCRIPTION_ICON_SCHEMA_VERSION].includes(publishedSubscriptionSchema)
    || (observedIconSubscriptionRevision !== null && (
      !Number.isSafeInteger(observedIconSubscriptionRevision.counter) || observedIconSubscriptionRevision.counter < 1
      || !cleanId(observedIconSubscriptionRevision.writerId, MAX_WRITER_ID_LENGTH)
    ))
    || !Number.isSafeInteger(pendingSubscriptionCounter) || pendingSubscriptionCounter < 0
    || pendingSubscriptionCounter > subscriptionCounter
    || (pendingSubscriptionDocument !== null && (
      pendingSubscriptionCounter === 0
      || !validSubscriptionDocument(pendingSubscriptionDocument, writerFilenameForId(pendingSubscriptionDocument.writerId))
      || pendingSubscriptionDocument.revision.counter !== pendingSubscriptionCounter
    ))
    || !Number.isSafeInteger(deletionCounter) || deletionCounter < 0
  ) return null;
  const deletions = document.deletions === undefined
    ? []
    : validDeletionTargets(document.deletions);
  if (!deletions) return null;
  return {
    schemaVersion: REVISION_LEDGER_SCHEMA_VERSION,
    kind: 'icloud-revision-ledger',
    devices,
    subscriptionCounter,
    publishedSubscriptionCounter,
    publishedSubscriptionSchema,
    observedIconSubscriptionRevision,
    pendingSubscriptionCounter,
    pendingSubscriptionDocument,
    deletionCounter,
    deletions
  };
}

function stableSerialize(value) {
  if (Array.isArray(value)) return `[${value.map(stableSerialize).join(',')}]`;
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableSerialize(value[key])}`).join(',')}}`;
}

function semanticDeviceFingerprint(record) {
  const semantic = record && typeof record === 'object' && !Array.isArray(record) ? { ...record } : record;
  if (semantic && typeof semantic === 'object') {
    // These are publication freshness fields only. Nested timestamps such as
    // limit resets and history data remain part of the semantic fingerprint.
    delete semantic.updatedAt;
    delete semantic.receivedAt;
  }
  return crypto.createHash('sha256').update(stableSerialize(semantic)).digest('hex');
}

function fixedRangePageHash(rows) {
  const json = JSON.stringify(rows, (_key, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  });
  return crypto.createHash('sha256').update(json).digest('hex');
}

function createIcloudSyncStore(options = {}) {
  const fsApi = resolveFsApi(options.fsApi);
  const platform = options.platform || process.platform;
  const hostPlatform = options.hostPlatform || process.platform;
  const home = options.home || os.homedir();
  const writerId = cleanId(options.writerId || options.deviceId || os.hostname(), MAX_WRITER_ID_LENGTH) || 'unknown-writer';
  const revisionLedgerPath = options.revisionLedgerPath || defaultRevisionLedgerPath(home, writerId);
  const staleAfterMs = Number.isFinite(options.staleAfterMs) && options.staleAfterMs > 0
    ? options.staleAfterMs
    : DEFAULT_STALE_AFTER_MS;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const deviceCache = new Map();
  const subscriptionCache = new Map();
  const deletionCache = new Map();
  let lastPaths = pathLayout({ platform, home, cloudDocsRoot: options.cloudDocsRoot });
  let lastError = null;
  let pathStatusOverride = null;
  let pathProbePromise = null;
  let revisionLedger = emptyRevisionLedger();
  let revisionLedgerLoaded = false;
  let revisionLedgerLoadPromise = null;
  let revisionLedgerQueue = Promise.resolve();
  let deviceMutationQueue = Promise.resolve();
  let subscriptionMutationQueue = Promise.resolve();
  let publishingSubscription = false;
  let pendingRecoveryPromise = null;
  let acceptingMutations = true;
  let closePromise = null;
  let lastDeviceFingerprint = '';
  let lastDeviceWriteAt = null;

  function stoppedMutationError() {
    const error = new Error('iCloud sync store is closed');
    error.code = 'icloud_stopped';
    return error;
  }

  function enqueueDeviceMutation(run) {
    if (!acceptingMutations) return Promise.reject(stoppedMutationError());
    const task = deviceMutationQueue.then(run, run);
    deviceMutationQueue = task.catch(() => {});
    return task;
  }

  function enqueueSubscriptionMutation(run) {
    if (!acceptingMutations) return Promise.reject(stoppedMutationError());
    const task = subscriptionMutationQueue.then(run, run);
    subscriptionMutationQueue = task.catch(() => {});
    return task;
  }

  async function waitForIdle() {
    while (true) {
      const queues = [deviceMutationQueue, subscriptionMutationQueue, revisionLedgerQueue, pendingRecoveryPromise];
      await Promise.allSettled(queues);
      if (
        queues[0] === deviceMutationQueue
        && queues[1] === subscriptionMutationQueue
        && queues[2] === revisionLedgerQueue
        && !pendingRecoveryPromise
      ) return;
    }
  }

  function whenIdle() {
    return closePromise || waitForIdle();
  }

  function close() {
    acceptingMutations = false;
    if (!closePromise) closePromise = waitForIdle();
    return closePromise;
  }

  async function refreshPaths() {
    if (!pathProbePromise) {
      pathProbePromise = pathState({
        platform,
        home,
        cloudDocsRoot: options.cloudDocsRoot,
        fsApi
      }).finally(() => { pathProbePromise = null; });
    }
    const current = await pathProbePromise;
    if (!current.available) pathStatusOverride = null;
    lastPaths = pathStatusOverride && pathStatusOverride.syncRoot === current.syncRoot
      ? { ...current, status: pathStatusOverride.status, reason: pathStatusOverride.reason }
      : current;
    return lastPaths;
  }

  function paths() {
    return lastPaths;
  }

  async function availablePaths() {
    const current = await refreshPaths();
    if (!current.supported || !current.available) return { paths: current, error: null };
    try {
      const ensured = await ensureSyncDirectories(current, fsApi);
      lastPaths = ensured;
      return { paths: ensured, error: null };
    } catch (error) {
      lastError = { category: 'root-create-failed', error };
      pathStatusOverride = { syncRoot: current.syncRoot, status: 'error', reason: 'root-create-failed' };
      lastPaths = { ...current, status: 'error', reason: 'root-create-failed', error };
      return { paths: lastPaths, error };
    }
  }

  function status() {
    const current = paths();
    return {
      supported: current.supported,
      available: current.available,
      state: current.status,
      reason: current.reason,
      root: current.displayRoot,
      syncRoot: current.syncRoot,
      devicesRoot: current.devicesRoot,
      subscriptionsRoot: current.subscriptionsRoot,
      deletionsRoot: current.deletionsRoot,
      revisionLedgerPath,
      lastErrorCategory: lastError?.category || ''
    };
  }

  function clearError() {
    lastError = null;
  }

  async function listFiles(directory, matcher) {
    try {
      const filenames = await fsApi.readdir(directory);
      return { ok: true, files: filenames.filter((filename) => matcher(filename)).sort() };
    } catch (error) {
      return {
        ok: false,
        reason: error?.code === 'ENOENT' ? 'directory-unavailable' : 'directory-read-failed',
        error
      };
    }
  }

  function cacheRecordsForDeletionTargets() {
    const targets = new Map();
    for (const document of deletionCache.values()) {
      for (const entry of document.deletions) {
        targets.set(entry.targetDeviceId, Math.max(targets.get(entry.targetDeviceId) || 0, entry.targetDeviceRevision));
      }
    }
    return targets;
  }

  function visibleDeviceEntries() {
    const deletionTargets = cacheRecordsForDeletionTargets();
    return [...deviceCache.values()].filter(({ document }) => {
      const targetRevision = deletionTargets.get(document.deviceId);
      return !Number.isSafeInteger(targetRevision) || document.revision > targetRevision;
    });
  }

  async function discoverDevices() {
    const available = await availablePaths();
    if (available.error || !available.paths.available) {
      const visible = visibleDeviceEntries();
      return {
        records: visible.map((entry) => entry.record),
        documents: visible.map((entry) => entry.document),
        status: status(),
        errors: available.error ? [{ category: available.paths.reason || 'root-unavailable' }] : []
      };
    }
    const errors = [];
    const [deviceListing, deletionListing] = await Promise.all([
      listFiles(available.paths.devicesRoot, isKnownDeviceFilename),
      listFiles(available.paths.deletionsRoot, isKnownWriterFilename)
    ]);
    if (!deviceListing.ok) errors.push({ category: deviceListing.reason });
    if (!deletionListing.ok) errors.push({ category: deletionListing.reason });

    for (const filename of deviceListing.files || []) {
      const result = await readJsonFile(
        fsApi,
        path.join(available.paths.devicesRoot, filename),
        MAX_ICLOUD_DOCUMENT_BYTES,
        platform,
        hostPlatform
      );
      const document = result.ok ? validDeviceDocument(result.value, filename) : null;
      if (!document) {
        errors.push({ category: result.reason || 'invalid-device-document', filename });
        continue;
      }
      const prior = deviceCache.get(filename);
      if (!prior || document.revision > prior.document.revision) {
        deviceCache.set(filename, { document, record: document.record });
      }
    }
    for (const filename of deletionListing.files || []) {
      const result = await readJsonFile(
        fsApi,
        path.join(available.paths.deletionsRoot, filename),
        MAX_ICLOUD_DOCUMENT_BYTES,
        platform,
        hostPlatform
      );
      const document = result.ok ? validDeletionDocument(result.value, filename) : null;
      if (!document) {
        errors.push({ category: result.reason || 'invalid-device-deletion-document', filename });
        continue;
      }
      const prior = deletionCache.get(filename);
      if (!prior || compareSubscriptionRevision(document.revision, prior.revision) > 0) {
        deletionCache.set(filename, document);
      }
    }

    const visible = visibleDeviceEntries();
    return {
      records: visible.map((entry) => entry.record),
      documents: visible.map((entry) => entry.document),
      status: status(),
      errors
    };
  }

  async function loadRevisionLedger() {
    if (revisionLedgerLoaded) return revisionLedger;
    if (!revisionLedgerLoadPromise) {
      revisionLedgerLoadPromise = (async () => {
        const result = await readJsonFile(fsApi, revisionLedgerPath, MAX_REVISION_LEDGER_BYTES, platform, hostPlatform);
        if (!result.ok) {
          if (result.reason === 'missing') {
            revisionLedger = emptyRevisionLedger();
            revisionLedgerLoaded = true;
            return revisionLedger;
          }
          const error = new Error(`iCloud revision ledger unavailable: ${result.reason}`);
          error.code = result.reason === 'document-too-large' ? 'revision-ledger-too-large' : 'revision-ledger-invalid';
          throw error;
        }
        const valid = validRevisionLedger(result.value);
        if (!valid) {
          const error = new Error('Invalid iCloud revision ledger');
          error.code = 'revision-ledger-invalid';
          throw error;
        }
        revisionLedger = valid;
        revisionLedgerLoaded = true;
        return revisionLedger;
      })().finally(() => { revisionLedgerLoadPromise = null; });
    }
    return revisionLedgerLoadPromise;
  }

  async function refreshRevisionLedger() {
    const current = await loadRevisionLedger();
    const result = await readJsonFile(fsApi, revisionLedgerPath, MAX_REVISION_LEDGER_BYTES, platform, hostPlatform);
    if (!result.ok) {
      if (result.reason === 'missing') return current;
      const error = new Error(`iCloud revision ledger unavailable: ${result.reason}`);
      error.code = result.reason === 'document-too-large' ? 'revision-ledger-too-large' : 'revision-ledger-invalid';
      throw error;
    }
    const disk = validRevisionLedger(result.value);
    if (!disk) {
      const error = new Error('Invalid iCloud revision ledger');
      error.code = 'revision-ledger-invalid';
      throw error;
    }
    const devices = { ...current.devices };
    for (const [deviceId, revision] of Object.entries(disk.devices)) {
      devices[deviceId] = Math.max(Number(devices[deviceId] || 0), revision);
    }
    const deletionTargets = new Map();
    for (const { targetDeviceId, targetDeviceRevision } of [...current.deletions, ...disk.deletions]) {
      deletionTargets.set(targetDeviceId, Math.max(deletionTargets.get(targetDeviceId) || 0, targetDeviceRevision));
    }
    return {
      ...current,
      devices,
      subscriptionCounter: Math.max(current.subscriptionCounter, disk.subscriptionCounter),
      publishedSubscriptionCounter: Math.max(current.publishedSubscriptionCounter, disk.publishedSubscriptionCounter),
      publishedSubscriptionSchema: Math.max(current.publishedSubscriptionSchema, disk.publishedSubscriptionSchema),
      observedIconSubscriptionRevision: compareSubscriptionRevision(current.observedIconSubscriptionRevision, disk.observedIconSubscriptionRevision) >= 0
        ? current.observedIconSubscriptionRevision : disk.observedIconSubscriptionRevision,
      // Zero is a completed/failed reservation, not a missing counter. Do not
      // resurrect an in-memory pending marker after disk has cleared it.
      pendingSubscriptionCounter: disk.pendingSubscriptionCounter,
      pendingSubscriptionDocument: disk.pendingSubscriptionDocument,
      deletionCounter: Math.max(current.deletionCounter, disk.deletionCounter),
      deletions: [...deletionTargets].map(([targetDeviceId, targetDeviceRevision]) => ({ targetDeviceId, targetDeviceRevision }))
        .sort((left, right) => left.targetDeviceId.localeCompare(right.targetDeviceId))
    };
  }

  function allocateRevision(update) {
    const task = revisionLedgerQueue.then(async () => {
      const current = await refreshRevisionLedger();
      const next = await update(current);
      if (next.ledger !== current) {
        await atomicWriteJson(fsApi, revisionLedgerPath, next.ledger, {
          platform,
          hostPlatform,
          maxBytes: MAX_REVISION_LEDGER_BYTES
        });
      }
      revisionLedger = next.ledger;
      return next.revision;
    });
    revisionLedgerQueue = task.catch(() => {});
    return task;
  }

  async function nextDeviceRevision(deviceId, observedRevision) {
    return allocateRevision(async (ledger) => {
      const previous = Number(ledger.devices[deviceId] || 0);
      const revision = Math.max(previous, observedRevision || 0) + 1;
      const nextLedger = {
        ...ledger,
        devices: { ...ledger.devices, [deviceId]: revision }
      };
      return { revision, ledger: nextLedger };
    });
  }

  async function reserveSubscriptionDocument(observedCounter, schemaVersion, subscriptions) {
    return allocateRevision(async (ledger) => {
      const counter = Math.max(ledger.subscriptionCounter, observedCounter) + 1;
      const document = {
        schemaVersion,
        kind: 'subscriptions',
        writerId,
        revision: { counter, writerId },
        updatedAt: nowIso(now),
        subscriptions
      };
      // Never persist a candidate that recovery cannot publish after a crash.
      boundedJsonBody(document, MAX_ICLOUD_DOCUMENT_BYTES);
      return {
        revision: document,
        ledger: {
          ...ledger,
          subscriptionCounter: counter,
          pendingSubscriptionCounter: counter,
          pendingSubscriptionDocument: document
        }
      };
    });
  }

  async function markPublishedSubscription({ revision: { counter }, schemaVersion }) {
    await allocateRevision(async (ledger) => ({
      revision: counter,
      ledger: {
        ...ledger,
        publishedSubscriptionCounter: Math.max(ledger.publishedSubscriptionCounter, counter),
        publishedSubscriptionSchema: Math.max(ledger.publishedSubscriptionSchema, schemaVersion),
        pendingSubscriptionCounter: ledger.pendingSubscriptionCounter === counter ? 0 : ledger.pendingSubscriptionCounter,
        pendingSubscriptionDocument: ledger.pendingSubscriptionCounter === counter ? null : ledger.pendingSubscriptionDocument
      }
    }));
  }

  async function clearPendingSubscription(counter) {
    await allocateRevision(async (ledger) => ({
      revision: counter,
      ledger: {
        ...ledger,
        pendingSubscriptionCounter: ledger.pendingSubscriptionCounter === counter ? 0 : ledger.pendingSubscriptionCounter,
        pendingSubscriptionDocument: ledger.pendingSubscriptionCounter === counter ? null : ledger.pendingSubscriptionDocument
      }
    }));
  }

  function deviceHeartbeatMs(wire) {
    const effectiveStaleAfterMs = staleAfterMsForSyncUpload(wire?.syncUploadIntervalMs, staleAfterMs);
    return effectiveStaleAfterMs > 0 ? Math.max(1_000, Math.floor(effectiveStaleAfterMs / 2)) : 0;
  }

  function cachedDeviceIsVisible(deviceId, revision) {
    const targetRevision = cacheRecordsForDeletionTargets().get(deviceId);
    if (!Number.isSafeInteger(targetRevision)) return true;
    const observedRevision = revision ?? deviceCache.get(deviceFilenameForId(deviceId))?.document.revision ?? 0;
    return observedRevision > targetRevision;
  }

  function rangeFile(paths, filename, revision, part) {
    return path.join(paths.fixedRangesRoot, `${filename.slice(0, -5)}-${revision}-${part}.json`);
  }

  function contentRangeFile(paths, filename, hash) {
    return path.join(paths.fixedRangesRoot, `${filename.slice(0, -5)}-sha256-${hash}.json`);
  }

  async function readRevisionRangePart(paths, filename, document, part, maxBytes) {
    const file = await readJsonFile(fsApi, rangeFile(paths, filename, document.revision, part), maxBytes, platform, hostPlatform);
    return file.ok && file.value?.deviceId === document.deviceId && file.value?.revision === document.revision
      ? file.value : null;
  }

  async function readRangeIndex(paths, filename, document) {
    const index = await readRevisionRangePart(paths, filename, document, 'index', MAX_ICLOUD_DOCUMENT_BYTES);
    const ranges = index && admitFixedRangeIndex(index.ranges, index.totalPages);
    if (!ranges) return null;
    if (!document.contentFixedRanges) return { ranges };
    const { pageHashes } = index;
    if (!Array.isArray(pageHashes) || pageHashes.length !== index.totalPages
      || pageHashes.some(hash => typeof hash !== 'string' || !FIXED_RANGE_HASH_RE.test(hash))) return null;
    return { ranges, pageHashes };
  }

  async function readContentRangePage(target, deviceId, hash) {
    const file = await readJsonFile(fsApi, target, MAX_FIXED_RANGE_FILE_BYTES, platform, hostPlatform);
    const rows = file.ok && file.value?.deviceId === deviceId && file.value.rows;
    return Array.isArray(rows) && fixedRangePageHash(rows) === hash ? rows : null;
  }

  async function pruneFixedRanges(paths, filename, previous, revision, pageHashes) {
    const prefix = filename.slice(0, -5) + '-';
    const { files } = await listFiles(paths.fixedRangesRoot, name => name.startsWith(prefix));
    const previousIndex = previous?.contentFixedRanges ? await readRangeIndex(paths, filename, previous) : null;
    // An evicted or incomplete previous index may still reference local pages.
    // A missing device document can also leave the previous revision unknown.
    const hasNewerIndex = files?.some(name => Number(/^(\d+)-index\.json$/.exec(name.slice(prefix.length))?.[1]) > revision);
    const canPrunePages = previous && (!previous.contentFixedRanges || previousIndex)
      && !hasNewerIndex;
    const retainedHashes = new Set([...pageHashes, ...(previousIndex?.pageHashes || [])]);
    for (const name of files || []) {
      const part = name.slice(prefix.length);
      const prior = Number(/^(\d+)-(?:index|\d+)\.json$/.exec(part)?.[1]);
      const hash = /^sha256-([a-f0-9]{64})\.json$/.exec(part)?.[1];
      const obsoleteRevision = prior < revision && prior !== previous?.revision;
      const obsoletePage = canPrunePages && hash && !retainedHashes.has(hash);
      if (obsoleteRevision || obsoletePage) {
        await fsApi.unlink(path.join(paths.fixedRangesRoot, name)).catch(() => {});
      }
    }
  }

  function fixedRangeRevisions() {
    return Object.fromEntries(visibleDeviceEntries().flatMap(({ document }) => (
      document.fixedRanges ? [[document.deviceId, String(document.revision)]] : []
    )));
  }

  async function readFixedRange(deviceId, name, window, revision) {
    const filename = deviceFilenameForId(deviceId);
    const document = deviceCache.get(filename)?.document;
    if (!document?.fixedRanges || String(document.revision) !== revision
      || !cachedDeviceIsVisible(deviceId, document.revision)) return null;
    const available = await availablePaths();
    if (available.error || !available.paths.available) return null;
    const { paths } = available;
    const index = await readRangeIndex(paths, filename, document);
    const ranges = index?.ranges;
    const range = ranges?.[name];
    if (range?.start !== window.start || range.end !== window.end
      || !rangesMatchDeviceDay(ranges, document.record.periodWindows?.today?.key)) return null;
    const pages = [];
    for (let page = range.firstPage; page < range.firstPage + range.pageCount; page += 1) {
      const hash = index.pageHashes?.[page];
      const storedRows = hash
        ? await readContentRangePage(contentRangeFile(paths, filename, hash), deviceId, hash)
        : (await readRevisionRangePart(paths, filename, document, page, MAX_FIXED_RANGE_FILE_BYTES))?.rows;
      const rows = admitFixedRangePage(storedRows, { projectsEnabled: document.record.projectsEnabled !== false });
      if (!rows) return null;
      pages.push(rows);
    }
    if (String(deviceCache.get(filename)?.document.revision) !== revision
      || !cachedDeviceIsVisible(deviceId, document.revision)) return null;
    return decodeFixedRangePeriod(ranges, pages, name);
  }

  async function writeFixedRanges(paths, filename, deviceId, revision, encoded, pageHashes) {
    await ensureDirectory(fsApi, paths.fixedRangesRoot);
    for (const [page, rows] of encoded.pages.entries()) {
      const hash = pageHashes[page];
      const target = contentRangeFile(paths, filename, hash);
      if (await readContentRangePage(target, deviceId, hash)) continue;
      await atomicWriteJson(fsApi, target, { deviceId, rows }, { platform, hostPlatform, maxBytes: MAX_FIXED_RANGE_FILE_BYTES });
    }
    await atomicWriteJson(fsApi, rangeFile(paths, filename, revision, 'index'), {
      deviceId, revision, ranges: encoded.ranges, totalPages: pageHashes.length, pageHashes
    }, { platform, hostPlatform });
  }

  async function writeDeviceNow(record) {
    const wire = toWireRecord(record);
    if (!wire) {
      const error = new Error('Invalid iCloud device record');
      error.code = 'invalid_record';
      throw error;
    }
    const deviceId = cleanId(wire.deviceId, MAX_DEVICE_ID_LENGTH);
    const filename = deviceFilenameForId(deviceId);
    if (!deviceId || !filename) {
      const error = new Error('Invalid device id');
      error.code = 'invalid_device_id';
      throw error;
    }
    const available = await availablePaths();
    if (available.error || !available.paths.available) {
      const error = new Error('iCloud Drive is unavailable');
      error.code = available.paths.reason || 'icloud_unavailable';
      throw error;
    }
    const target = path.join(available.paths.devicesRoot, filename);
    const prior = deviceCache.get(filename);
    const existing = await readJsonFile(fsApi, target, MAX_ICLOUD_DOCUMENT_BYTES, platform, hostPlatform);
    const existingDocument = existing.ok ? validDeviceDocument(existing.value, filename) : null;
    const previous = (prior?.document.revision || 0) > (existingDocument?.revision || 0)
      ? prior.document : existingDocument;
    const publishedRevision = previous?.revision || 0;
    const deletionTargetRevision = cacheRecordsForDeletionTargets().get(deviceId);
    const observedRevision = Math.max(publishedRevision, deletionTargetRevision || 0);
    let encoded;
    if (record.nativeRanges) {
      try {
        const candidate = encodeFixedRangeSnapshot(record, { maxPageBytes: FIXED_RANGE_PAGE_BYTES });
        if (admitFixedRangeIndex(candidate.ranges, candidate.pages.length)
          && rangesMatchDeviceDay(candidate.ranges, wire.periodWindows?.today?.key)) encoded = candidate;
      } catch (_) { /* optional range detail cannot block the ordinary publication */ }
    }
    const pageHashes = encoded ? encoded.pages.map(fixedRangePageHash) : [];
    const fingerprint = semanticDeviceFingerprint(encoded ? { ...wire, fixedRanges: encoded.ranges, pageHashes } : wire);
    const elapsedMs = lastDeviceWriteAt === null ? Number.POSITIVE_INFINITY : Math.max(0, now() - lastDeviceWriteAt);
    if (
      lastDeviceFingerprint === fingerprint
      && existingDocument
      && deviceHeartbeatMs(wire) > elapsedMs
      && (!Number.isSafeInteger(deletionTargetRevision) || publishedRevision > deletionTargetRevision)
    ) {
      return { ...previous, skipped: true, visible: cachedDeviceIsVisible(deviceId, publishedRevision) };
    }

    const revision = await nextDeviceRevision(deviceId, observedRevision);
    const indexPath = rangeFile(available.paths, filename, revision, 'index');
    // Shared pages may still be referenced by a readable older publication.
    // Only roll back this revision's index. Later pruning reclaims orphan pages.
    const discardIndex = () => fsApi.unlink(indexPath).catch(() => {});
    let fixedRanges = false;
    if (encoded) {
      try {
        await writeFixedRanges(available.paths, filename, deviceId, revision, encoded, pageHashes);
        fixedRanges = CONTENT_FIXED_RANGES;
      } catch (error) {
        if (error.atomicWriteRenamed) await discardIndex();
      }
    }
    const document = {
      schemaVersion: ICLOUD_SCHEMA_VERSION,
      kind: 'device',
      deviceId,
      revision,
      updatedAt: String(wire.updatedAt || nowIso(now)),
      ...(fixedRanges ? { fixedRanges } : {}),
      record: wire
    };
    try {
      await atomicWriteJson(fsApi, target, document, {
        platform,
        hostPlatform,
        maxBytes: MAX_ICLOUD_DOCUMENT_BYTES
      });
    } catch (error) {
      if (!error.atomicWriteRenamed && fixedRanges) await discardIndex();
      lastError = { category: error.code === 'document_too_large' ? 'document-too-large' : 'device-write-failed', error };
      error.code = error.code || lastError.category;
      throw error;
    }
    const normalized = validDeviceDocument(document, filename);
    deviceCache.set(filename, { document: normalized, record: normalized.record });
    lastDeviceFingerprint = encoded && !fixedRanges ? null : fingerprint;
    lastDeviceWriteAt = now();
    if (encoded || previous?.fixedRanges) {
      await pruneFixedRanges(available.paths, filename, previous, revision, fixedRanges ? pageHashes : []);
    }
    return { ...normalized, skipped: false, visible: cachedDeviceIsVisible(deviceId, revision) };
  }

  function writeDevice(record, { retiredDeviceIds = [] } = {}) {
    return enqueueDeviceMutation(async () => {
      const written = await writeDeviceNow(record);
      // The replacement must exist before hiding any former identity. Keep this
      // in the device mutation lane so shutdown drains the entire handoff.
      if (written.visible !== false) {
        for (const id of new Set(retiredDeviceIds)) {
          if (id && id !== written.deviceId) await deleteDeviceNow(id);
        }
      }
      return written;
    });
  }

  async function deleteDeviceNow(deviceId, { onlyIfStale = false } = {}) {
    const id = cleanId(deviceId, MAX_DEVICE_ID_LENGTH);
    const filename = deviceFilenameForId(id);
    if (!filename) {
      const error = new Error('Invalid device id');
      error.code = 'invalid_device_id';
      throw error;
    }
    const available = await availablePaths();
    if (available.error || !available.paths.available) {
      const error = new Error('iCloud Drive is unavailable');
      error.code = available.paths.reason || 'icloud_unavailable';
      throw error;
    }
    // Refresh first so a device that is present in the last-good cache, but
    // temporarily absent from the directory, still gets a precise tombstone.
    const discoveredDevices = await discoverDevices();
    if (onlyIfStale && discoveredDevices.errors.length) {
      throw Object.assign(new Error('Device discovery is incomplete'), { code: 'device_not_stale' });
    }
    const existingDevice = await readJsonFile(
      fsApi,
      path.join(available.paths.devicesRoot, filename),
      MAX_ICLOUD_DOCUMENT_BYTES,
      platform,
      hostPlatform
    );
    const existingDocument = existingDevice.ok ? validDeviceDocument(existingDevice.value, filename) : null;
    if (onlyIfStale) {
      const record = existingDocument?.record;
      const cachedRevision = deviceCache.get(filename)?.document?.revision || 0;
      const ageMs = now() - Date.parse(record?.receivedAt || record?.updatedAt || 0);
      const staleAfter = staleAfterMsForSyncUpload(record?.syncUploadIntervalMs, staleAfterMs);
      if (!record || existingDocument.revision < cachedRevision
        || !Number.isFinite(ageMs) || staleAfter <= 0 || ageMs <= staleAfter) {
        throw Object.assign(new Error('Device is not confirmed stale'), { code: 'device_not_stale' });
      }
    }
    const ledger = await refreshRevisionLedger();
    const targetDeviceRevision = Math.max(
      Number(ledger.devices[id] || 0),
      Number(deviceCache.get(filename)?.document?.revision || 0),
      Number(existingDocument?.revision || 0)
    );
    const deletionFilename = writerFilenameForId(writerId);
    const prior = deletionCache.get(deletionFilename);
    const ownFile = await readJsonFile(
      fsApi,
      path.join(available.paths.deletionsRoot, deletionFilename),
      MAX_ICLOUD_DOCUMENT_BYTES,
      platform,
      hostPlatform
    );
    const ownDocument = ownFile.ok ? validDeletionDocument(ownFile.value, deletionFilename) : null;
    // The writer file is a complete snapshot. Preserve targets locally so an
    // unavailable file after restart cannot make a later deletion undo an older one.
    if (ledger.deletionCounter > 0 && !prior && !ownDocument && ledger.deletions.length === 0) {
      const error = new Error('The previous iCloud deletion snapshot is unavailable');
      error.code = 'deletion_snapshot_unavailable';
      throw error;
    }
    const deletionMap = new Map();
    for (const entry of [...ledger.deletions, ...(prior?.deletions || []), ...(ownDocument?.deletions || [])]) {
      deletionMap.set(entry.targetDeviceId, Math.max(deletionMap.get(entry.targetDeviceId) || 0, entry.targetDeviceRevision));
    }
    deletionMap.set(id, Math.max(deletionMap.get(id) || 0, targetDeviceRevision));
    for (const { targetDeviceId, targetDeviceRevision: knownRevision } of (await refreshRevisionLedger()).deletions) {
      deletionMap.set(targetDeviceId, Math.max(deletionMap.get(targetDeviceId) || 0, knownRevision));
    }
    const deletions = [...deletionMap.entries()]
      .map(([targetDeviceId, targetDeviceRevision]) => ({ targetDeviceId, targetDeviceRevision }))
      .sort((left, right) => left.targetDeviceId.localeCompare(right.targetDeviceId));
    if (deletions.length > MAX_DELETIONS_PER_WRITER) {
      const error = new Error('Too many iCloud device deletion markers');
      error.code = 'deletion-ledger-full';
      throw error;
    }
    const observedCounter = Math.max(Number(prior?.revision?.counter || 0), Number(ownDocument?.revision?.counter || 0));
    const revision = await allocateRevision(async (current) => ({
      revision: Math.max(current.deletionCounter, observedCounter) + 1,
      ledger: {
        ...current,
        deletionCounter: Math.max(current.deletionCounter, observedCounter) + 1,
        deletions
      }
    }));
    const document = {
      schemaVersion: ICLOUD_SCHEMA_VERSION,
      kind: 'device-deletions',
      writerId,
      revision: { counter: revision, writerId },
      updatedAt: nowIso(now),
      deletions
    };
    try {
      await atomicWriteJson(
        fsApi,
        path.join(available.paths.deletionsRoot, deletionFilename),
        document,
        { platform, hostPlatform, maxBytes: MAX_ICLOUD_DOCUMENT_BYTES }
      );
    } catch (error) {
      lastError = { category: 'device-delete-failed', error };
      error.code = error.code || lastError.category;
      throw error;
    }
    deletionCache.set(deletionFilename, validDeletionDocument(document, deletionFilename));
    return { deleted: true, deviceId: id, targetDeviceRevision };
  }

  function deleteDevice(deviceId, { onlyIfStale = false } = {}) {
    return enqueueDeviceMutation(() => deleteDeviceNow(deviceId, { onlyIfStale }));
  }

  async function recoverPendingSubscription(available) {
    const ledger = await loadRevisionLedger();
    const pending = ledger.pendingSubscriptionDocument;
    if (!pending || !available.paths.available || publishingSubscription || !acceptingMutations) return;
    if (pendingRecoveryPromise) return pendingRecoveryPromise;
    pendingRecoveryPromise = publishPendingSubscription(pending, available).finally(() => { pendingRecoveryPromise = null; });
    return pendingRecoveryPromise;
  }

  async function publishPendingSubscription(pending, available) {
    if (pending.writerId !== writerId) {
      throw Object.assign(new Error('iCloud writer identity does not match the pending snapshot'), { code: 'subscription-writer-changed' });
    }
    const filename = writerFilenameForId(writerId);
    const pathToOwnSnapshot = path.join(available.paths.subscriptionsRoot, filename);
    const result = await readJsonFile(fsApi, pathToOwnSnapshot, MAX_ICLOUD_DOCUMENT_BYTES, platform, hostPlatform);
    const visible = result.ok ? validSubscriptionDocument(result.value, filename) : null;
    const candidate = validSubscriptionDocument(pending, filename);
    // Schema version first, as discovery ranks them: a version 1 copy with a
    // higher counter neither settles a version 2 candidate nor gets replaced by
    // an older version 1 one.
    const order = visible ? compareSubscriptionDocuments(visible, candidate) : -1;
    if (order >= 0) {
      if (order === 0 && stableSerialize(visible.subscriptions) !== stableSerialize(candidate.subscriptions)) {
        throw Object.assign(new Error('The pending iCloud subscription snapshot differs from the visible copy'), { code: 'subscription-snapshot-unavailable' });
      }
      subscriptionCache.set(filename, visible);
      await markPublishedSubscription(pending);
      return;
    }
    if (!visible && result.reason !== 'missing') {
      throw Object.assign(new Error('The pending iCloud subscription snapshot cannot be verified'), { code: 'subscription-snapshot-unavailable' });
    }
    const cached = subscriptionCache.get(filename);
    if (cached && compareSubscriptionDocuments(cached, candidate) > 0) {
      throw Object.assign(new Error('A newer iCloud subscription snapshot was already observed'), { code: 'subscription-snapshot-unavailable' });
    }
    // Re-publish only the exact candidate persisted before the interrupted write.
    // As with a normal iCloud write, another writer not yet visible on this Mac
    // may still win later; this cannot provide atomic conflict detection.
    await atomicWriteJson(fsApi, pathToOwnSnapshot, pending, {
      platform, hostPlatform, maxBytes: MAX_ICLOUD_DOCUMENT_BYTES
    });
    subscriptionCache.set(filename, candidate);
    await markPublishedSubscription(pending);
  }

  async function discoverSubscriptions() {
    const available = await availablePaths();
    if (available.error || !available.paths.available) {
      const documents = [...subscriptionCache.values()];
      const winner = documents.slice().sort(compareSubscriptionDocuments).at(-1) || null;
      return {
        documents,
        winner,
        revisionToken: revisionToken(winner?.revision),
        status: status(),
        errors: available.error ? [{ category: available.paths.reason || 'root-unavailable' }] : []
      };
    }
    try {
      await recoverPendingSubscription(available);
    } catch (error) {
      return {
        documents: [...subscriptionCache.values()], winner: null, revisionToken: '', status: status(),
        errors: [{ category: error.code || 'subscription-recovery-failed' }]
      };
    }
    const listing = await listFiles(available.paths.subscriptionsRoot, isKnownWriterFilename);
    const errors = listing.ok ? [] : [{ category: listing.reason }];
    for (const filename of listing.files || []) {
      const result = await readJsonFile(
        fsApi,
        path.join(available.paths.subscriptionsRoot, filename),
        MAX_ICLOUD_DOCUMENT_BYTES,
        platform,
        hostPlatform
      );
      const document = result.ok ? validSubscriptionDocument(result.value, filename) : null;
      if (!document) {
        errors.push({ category: result.reason || 'invalid-subscription-document', filename });
        continue;
      }
      const prior = subscriptionCache.get(filename);
      if (!prior || compareSubscriptionDocuments(document, prior) > 0) {
        subscriptionCache.set(filename, document);
      }
    }
    const documents = [...subscriptionCache.values()];
    const winner = documents.slice().sort(compareSubscriptionDocuments).at(-1) || null;
    // A pending counter means the file may have landed before its success
    // marker. A failed write clears it; an interrupted write stays conservative
    // until its own snapshot is visible again.
    const ledger = await loadRevisionLedger();
    let observedIconRevision = ledger.observedIconSubscriptionRevision;
    // Keep the newest icon-capable winner across restarts, including versions
    // published by other Macs. An absent remote file can otherwise expose an
    // older ledger and let the user save changes that will disappear later.
    if (winner?.schemaVersion === SUBSCRIPTION_ICON_SCHEMA_VERSION
      && compareSubscriptionRevision(winner.revision, observedIconRevision) > 0) {
      try {
        observedIconRevision = await allocateRevision((current) => {
          const previous = current.observedIconSubscriptionRevision;
          if (compareSubscriptionRevision(winner.revision, previous) <= 0) {
            return { revision: previous, ledger: current };
          }
          return { revision: winner.revision, ledger: { ...current, observedIconSubscriptionRevision: winner.revision } };
        });
      } catch (error) {
        errors.push({ category: error.code || 'subscription-revision-write-failed' });
        return { documents, winner: null, revisionToken: '', status: status(), errors };
      }
    }
    if (observedIconRevision && (winner?.schemaVersion !== SUBSCRIPTION_ICON_SCHEMA_VERSION
      || compareSubscriptionRevision(winner.revision, observedIconRevision) < 0)) {
      errors.push({ category: 'subscription-snapshot-unavailable' });
      return { documents, winner: null, revisionToken: '', status: status(), errors };
    }
    const ownCounter = Math.max(ledger.publishedSubscriptionCounter, ledger.pendingSubscriptionCounter);
    const ownSchema = Math.max(ledger.publishedSubscriptionSchema, ledger.pendingSubscriptionDocument?.schemaVersion || 0);
    if (ownCounter > 0
      && !documents.some((document) => document.writerId === writerId
        && document.schemaVersion >= ownSchema
        && document.revision.counter >= ownCounter)
      // A snapshot without the published fields cannot stand in for this
      // writer's own, regardless of its counter.
      && compareSubscriptionDocuments(winner, { schemaVersion: ownSchema, revision: { counter: ownCounter, writerId } }) < 0) {
      errors.push({ category: 'subscription-snapshot-unavailable' });
      return { documents, winner: null, revisionToken: '', status: status(), errors };
    }
    return { documents, winner, revisionToken: revisionToken(winner?.revision), status: status(), errors };
  }

  async function writeSubscriptionsNow(subscriptions, { baseRevision = '' } = {}) {
    const normalized = normalizeSubscriptions(subscriptions);
    if (!Array.isArray(subscriptions) || normalized.length !== subscriptions.length) {
      const error = new Error('Invalid iCloud subscriptions');
      error.code = 'invalid_subscriptions';
      throw error;
    }
    const available = await availablePaths();
    if (available.error || !available.paths.available) {
      const error = new Error('iCloud Drive is unavailable');
      error.code = available.paths.reason || 'icloud_unavailable';
      throw error;
    }
    const current = await discoverSubscriptions();
    if (current.errors.length) {
      const error = new Error('The iCloud subscription snapshots could not be fully read');
      error.code = 'subscription_discovery_incomplete';
      throw error;
    }
    // A non-empty base is proof that the caller edited a known snapshot. If
    // that snapshot is temporarily invisible, accepting the write would let a
    // stale editor reset the shared list or its counter.
    if ((current.winner && baseRevision !== current.revisionToken) || (baseRevision && !current.winner)) {
      const error = new Error('The iCloud subscription list changed on another device');
      error.code = 'stale_write';
      error.current = current;
      throw error;
    }
    const maxCounter = current.documents.reduce((max, document) => Math.max(max, document.revision.counter), 0);
    const schemaVersion = hasCustomSubscriptionIcons(normalized)
      ? SUBSCRIPTION_ICON_SCHEMA_VERSION
      : Math.max(current.winner?.schemaVersion || 0, SUBSCRIPTION_SCHEMA_VERSION);
    // An empty array is an explicit, valid snapshot. Absence of files is not.
    publishingSubscription = true;
    let document;
    try {
      document = await reserveSubscriptionDocument(maxCounter, schemaVersion, normalized);
      const counter = document.revision.counter;
      const filename = writerFilenameForId(writerId);
      try {
        await atomicWriteJson(
          fsApi,
          path.join(available.paths.subscriptionsRoot, filename),
          document,
          { platform, hostPlatform, maxBytes: MAX_ICLOUD_DOCUMENT_BYTES }
        );
      } catch (error) {
        if (!error.atomicWriteRenamed) {
          try { await clearPendingSubscription(counter); } catch (_) { /* Keep the write uncertain if the ledger is unavailable. */ }
        }
        lastError = { category: error.code === 'document_too_large' ? 'document-too-large' : 'subscription-write-failed', error };
        error.code = error.code || lastError.category;
        throw error;
      }
      subscriptionCache.set(filename, validSubscriptionDocument(document, filename));
      await markPublishedSubscription(document);
    } finally {
      publishingSubscription = false;
    }
    const refreshed = await discoverSubscriptions();
    return { ...refreshed, written: document };
  }

  function writeSubscriptions(subscriptions, options = {}) {
    return enqueueSubscriptionMutation(() => writeSubscriptionsNow(subscriptions, options));
  }

  return {
    clearError,
    close,
    deleteDevice,
    discoverDevices,
    discoverSubscriptions,
    getLastGoodDevices: () => visibleDeviceEntries().map((entry) => entry.record),
    fixedRangeRevisions,
    readFixedRange,
    isDeviceVisible: cachedDeviceIsVisible,
    whenIdle,
    paths,
    status,
    writeDevice,
    writeSubscriptions
  };
}

module.exports = {
  ICLOUD_SCHEMA_VERSION,
  ICLOUD_SYNC_DIR,
  ICLOUD_SYNC_VERSION_DIR,
  MAX_ICLOUD_DOCUMENT_BYTES,
  atomicWriteJson,
  createIcloudSyncStore,
  defaultCloudDocsRoot,
  defaultRevisionLedgerPath,
  deviceFilenameForId,
  isKnownDeviceFilename,
  isKnownWriterFilename,
  pathState,
  readJsonFile,
  readOpenFlags,
  revisionToken,
  safePathForDisplay,
  semanticDeviceFingerprint,
  stripSensitive,
  syncDirectory,
  validDeletionDocument,
  writerFilenameForId
};
