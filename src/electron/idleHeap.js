'use strict';

// Reclaim V8's committed-but-unused pages while the widget is idle.
//
// A collection burst (the initial scan, a large Hub snapshot) grows the young
// and old generations to their allocation-rate peak. V8 does not collect again
// once the objects die because nothing is asking for the space, so the main
// process keeps hundreds of megabytes committed after the numbers on screen
// have long settled. The usage worker does the same after a publish; main has
// no such boundary, so it checks on a 15-second idle timer instead.
//
// A full collection blocks the main thread for tens of milliseconds. That is
// why it waits for the app to be idle, and why a collection that reclaims
// little raises the next threshold instead of repeating every tick.
//
// Renderers keep their own committed heap and expose `gc` through the app's
// js-flags switch. The scheduled renderer pass runs on every second recurring
// tick, regardless of main's heap threshold. It leaves visible windows alone.

// Main's live set is small: with the window open and live updates arriving it
// holds about 35-50 MiB, so a 64 MiB floor with 32 MiB of headroom almost never
// fired while the committed heap stayed well above what was in use.
const MIN_HEAP_TOTAL_BYTES = 32 * 1024 * 1024;
const RETAINED_HEADROOM_BYTES = 16 * 1024 * 1024;
// A focused widget can grow its nursery back between idle checks. Don't run
// another full collection there until committed memory has grown substantially.
const FOCUSED_HEAP_REGROWTH_BYTES = 32 * 1024 * 1024;
const DEFAULT_INTERVAL_MS = 15 * 1000;
// Run an extra main-only check during startup.
const DEFAULT_INITIAL_DELAY_MS = 20 * 1000;
// A hung inspector session would otherwise leave `running` true forever and
// stop every later pass. Main collection is cheap; ten seconds is already far
// beyond a healthy collection.
const DEFAULT_COLLECT_TIMEOUT_MS = 10 * 1000;
// After this many consecutive main-pass failures, stop asking a broken
// inspector to collect. Renderer collection is independent and keeps running.
const MAX_CONSECUTIVE_MAIN_FAILURES = 3;

function collectWithTimeout(session, timeoutMs = DEFAULT_COLLECT_TIMEOUT_MS) {
  // Start the post first: if the session is already unusable it throws here,
  // before a timeout timer exists to reject an unobserved promise.
  let collection;
  try {
    collection = session.post('HeapProfiler.collectGarbage');
  } catch (error) {
    return Promise.reject(error);
  }
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`idle heap collection timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  return Promise.race([collection, timeout]).finally(() => {
    clearTimeout(timer);
  });
}

async function defaultCollect() {
  const { Session } = require('node:inspector/promises');
  const session = new Session();
  session.connect();
  try {
    await collectWithTimeout(session);
  } finally {
    try { session.disconnect(); } catch (_) {}
  }
}

function createIdleHeapCollector(options = {}) {
  const intervalMs = Math.max(1000, Number(options.intervalMs) || DEFAULT_INTERVAL_MS);
  const initialDelayMs = Math.max(0, Number(options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS));
  const isIdle = options.isIdle || (() => true);
  const isFocused = options.isFocused || (() => false);
  const getHeap = options.getHeap || (() => process.memoryUsage());
  const collect = options.collect || defaultCollect;
  const collectRenderers = options.collectRenderers || null;
  const log = options.log || ((message) => console.warn(message));
  const setIntervalFn = options.setInterval || setInterval;
  const clearIntervalFn = options.clearInterval || clearInterval;
  const setTimeoutFn = options.setTimeout || setTimeout;
  const clearTimeoutFn = options.clearTimeout || clearTimeout;
  let timer = null;
  let initialTimer = null;
  let running = false;
  let rendererPassPending = false;
  let stopped = false;
  let thresholdBytes = MIN_HEAP_TOTAL_BYTES;
  let focusedThresholdBytes = MIN_HEAP_TOTAL_BYTES;
  let mainFailures = 0;
  let mainDisabled = false;

  async function run({ includeRenderers = true } = {}) {
    if (stopped || running) return false;
    if (!isIdle()) return false;
    const minBytes = isFocused() ? Math.max(thresholdBytes, focusedThresholdBytes) : thresholdBytes;
    const collectMain = !mainDisabled && getHeap().heapTotal >= minBytes;
    if (!collectMain && !(includeRenderers && collectRenderers)) return false;
    running = true;
    let collected = false;
    try {
      if (collectMain) {
        try {
          await collect();
          const { heapUsed, heapTotal } = getHeap();
          thresholdBytes = Math.max(MIN_HEAP_TOTAL_BYTES, heapUsed + RETAINED_HEADROOM_BYTES);
          focusedThresholdBytes = heapTotal + FOCUSED_HEAP_REGROWTH_BYTES;
          collected = true;
          mainFailures = 0;
        } catch (error) {
          // Heap collection is best effort; an inspector failure must not
          // affect the widget or make the next check impossible.
          mainFailures += 1;
          if (mainFailures >= MAX_CONSECUTIVE_MAIN_FAILURES && !mainDisabled) {
            mainDisabled = true;
            try {
              log(`[idle-heap] main heap collection disabled after ${mainFailures} consecutive failures: ${error?.message || error}`);
            } catch (_) {}
          }
        }
      }
      if (stopped) return collected;
      if (collectRenderers && (includeRenderers || rendererPassPending) && (!collectMain || isIdle())) {
        try {
          await collectRenderers();
        } catch (_) {
          // A renderer that is gone or unresponsive is skipped; the next idle
          // pass asks the remaining processes again.
        }
      }
      return collected;
    } finally {
      rendererPassPending = false;
      running = false;
    }
  }

  function start() {
    if (timer !== null || initialTimer !== null || stopped) return;
    initialTimer = setTimeoutFn(() => {
      initialTimer = null;
      void run({ includeRenderers: false });
    }, initialDelayMs);
    initialTimer?.unref?.();
    let includeRenderers = false;
    timer = setIntervalFn(() => {
      // An in-flight check can serve a renderer tick without starting more main GC.
      if (includeRenderers && running) rendererPassPending = true;
      else void run({ includeRenderers });
      includeRenderers = !includeRenderers;
    }, intervalMs);
    timer?.unref?.();
  }

  function stop() {
    stopped = true;
    if (initialTimer !== null) clearTimeoutFn(initialTimer);
    initialTimer = null;
    if (timer !== null) clearIntervalFn(timer);
    timer = null;
  }

  return { start, stop, run };
}

module.exports = {
  collectWithTimeout,
  createIdleHeapCollector,
  DEFAULT_COLLECT_TIMEOUT_MS,
  DEFAULT_INITIAL_DELAY_MS,
  DEFAULT_INTERVAL_MS,
  MIN_HEAP_TOTAL_BYTES
};
