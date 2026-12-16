'use strict';

// Worker half of the usage host. The collector, the usage transform and the
// session archive store all run on this thread, so the synchronous work around
// a scan — the watch delta, merging periods, session metadata, archive capture
// and projection — never blocks the thread that owns the widget's input and
// windows. usageHost.js is the owning side and documents the lifecycle.
//
// Everything the owner configured arrives as data. Its callbacks come back out
// as messages: summaries leave here already transformed, so the owner does not
// run the transform a second time.

const { parentPort, workerData } = require('node:worker_threads');

const { startCollector } = require('../collector');
const { createCursorUsageEventIndex } = require('../providers/cursor/usageEvents');
const { createSessionUsageArchiveStore } = require('./sessionUsageArchiveStore');
const { trackLiveSubprocesses } = require('../subprocessTermination');
const { createUsageTransform } = require('./usageTransform');

const config = workerData || {};
// Lists this thread's subprocesses where the owner can signal them if the
// process exits before this thread handles its stop.
trackLiveSubprocesses(config.liveSubprocesses);
const callbacks = config.callbacks || {};
const store = createSessionUsageArchiveStore({ cursorUsageEvents: createCursorUsageEventIndex() });
let collector = null;

function post(message) {
  try { parentPort.postMessage(message); } catch (_) { /* owner is gone */ }
}

// Attached to every message so the owner's synchronous getDiagnostics() can
// answer from the latest state this thread reported.
function diagnostics() {
  try { return collector?.getDiagnostics() ?? null; } catch (_) { return null; }
}

const transform = createUsageTransform({
  store,
  getSettings: () => config.transformSettings || {},
  onCaptureFailure: () => post({
    type: 'diagnostic',
    event: { subsystem: 'storage', code: 'storage-archive-update-failed' }
  })
});

// Return dead heap to the OS after publishing.
//
// On a large corpus, a full scan left about 44 MiB live, but the 96 MiB threshold
// with 32 MiB of post-GC headroom left about 93 MiB committed. A 64 MiB threshold
// with 16 MiB of headroom collects after that scan and keeps the isolate near its
// live set. The 10-second minimum interval bounds collection frequency during
// watch-tick bursts, and a collection that reclaims little still raises the
// next threshold above the live set.
const GC_THRESHOLD_BYTES = 64 * 1024 * 1024;
const GC_MIN_INTERVAL_MS = 10_000;
let gcThresholdBytes = GC_THRESHOLD_BYTES;
let lastGcAt = 0;

function collectDeadHeap({ releasedArchive = false } = {}) {
  const startedAt = Date.now();
  if (startedAt - lastGcAt < GC_MIN_INTERVAL_MS) return;
  if (!releasedArchive && process.memoryUsage().heapUsed < gcThresholdBytes) return;
  lastGcAt = startedAt;
  // Let the tick and postMessage serialization finish. A local inspector session
  // collects this worker's isolate without changing V8 flags or opening a port.
  setImmediate(async () => {
    let session;
    try {
      const { Session } = require('node:inspector/promises');
      session = new Session();
      session.connect();
      await session.post('HeapProfiler.collectGarbage');
      gcThresholdBytes = Math.max(GC_THRESHOLD_BYTES, process.memoryUsage().heapUsed + 16 * 1024 * 1024);
    } catch (_) {
      // GC is best effort; inspector failure must not stop usage publication.
    } finally {
      session?.disconnect();
    }
  });
}

// Keep short gaps between edits cheap. A large archive can hold tens of MiB
// even after GC. SQLite is authoritative and the next capture reloads it on
// this worker. Main and activity polling keep their own current data.
const ARCHIVE_IDLE_MS = 2 * 60 * 1000;
const LARGE_ARCHIVE_SESSIONS = 5000;
let archiveTimer;
let stopping = false;

function scheduleArchiveRelease(archive) {
  clearTimeout(archiveTimer);
  if (stopping || archive.sessionCount < LARGE_ARCHIVE_SESSIONS) return;
  archiveTimer = setTimeout(() => {
    try {
      transform.release();
    } catch (error) {
      // The store drops its in-memory state even if closing SQLite failed.
      post({ type: 'log', message: `[session-archive] release failed: ${error.message}` });
    }
    post({ type: 'archiveReleased', archive: transform.getState() });
    collectDeadHeap({ releasedArchive: true });
  }, ARCHIVE_IDLE_MS);
  archiveTimer.unref();
}

function transformed(type, summary, reason) {
  const visible = transform.transform(summary, reason, { preview: type === 'preview' });
  const archive = transform.getState();
  post({ type, summary: visible, reason, archive, diagnostics: diagnostics() });
  if (type === 'update') scheduleArchiveRelease(archive);
  collectDeadHeap();
  return visible;
}

collector = startCollector({
  ...config.options,
  onUpdate: (summary, reason) => transformed('update', summary, reason),
  ...(callbacks.cursorLoginChanged ? { onCursorLoginChanged: () => post({ type: 'cursorLoginChanged' }) } : {}),
  ...(callbacks.activity ? { onSessionActivity: (patch) => post({ type: 'activity', patch }) } : {}),
  ...(callbacks.preview ? { onPreview: (summary, reason) => { transformed('preview', summary, reason); } } : {}),
  ...(callbacks.error
    ? {
        onError: (error, reason) => post({
          type: 'error',
          reason,
          name: error?.name,
          message: error?.message || String(error),
          diagnostics: diagnostics()
        })
      }
    : {}),
  ...(callbacks.logger ? { logger: (message) => post({ type: 'log', message }) } : {}),
  onDiagnosticEvent: (event) => post({ type: 'diagnostic', event, diagnostics: diagnostics() })
});
post({ type: 'diagnostics', diagnostics: diagnostics() });

const CALLS = new Set(['tick', 'refreshClient', 'whenIdle', 'setCodexDotsVisible']);

function call(message) {
  Promise.resolve()
    .then(() => collector[message.method](...(message.args || [])))
    .then(
      (value) => post({ type: 'result', id: message.id, value, diagnostics: diagnostics() }),
      (error) => post({
        type: 'result',
        id: message.id,
        error: { name: error?.name, message: error?.message || String(error) },
        diagnostics: diagnostics()
      })
    );
}

async function stop(options) {
  stopping = true;
  clearTimeout(archiveTimer);
  // A throwing stop must still close the store and report back; the owner
  // would otherwise only learn of the exit from its grace timer.
  try { collector.stop(options); } catch (_) {}
  // The store is closed only once no tick is left to capture into it.
  try { await collector.whenIdle(); } catch (_) {}
  try { store.close(); } catch (_) {}
  post({ type: 'stopped', diagnostics: diagnostics() });
}

parentPort.on('message', (message) => {
  if (message?.type === 'call' && CALLS.has(message.method)) {
    call(message);
    return;
  }
  if (message?.type === 'transformSettings') {
    config.transformSettings = message.settings || {};
    post({ type: 'transformSettingsApplied' });
    return;
  }
  if (message?.type === 'stop') void stop(message.options || {});
});
