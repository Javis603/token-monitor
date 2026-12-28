// @ts-check
'use strict';

const QUIET_MS = 1000;
const MAX_WAIT_MS = 3000;

/**
 * The device runtime publishes complete records in revision order. A newer
 * immediate record already includes the latest limits and can replace a batch.
 * @template RecordValue
 * @param {{
 *   enqueue: (value: RecordValue, revision?: number) => Promise<unknown>,
 *   flush: () => Promise<void>,
 *   stop: () => void,
 *   readOnlyPeriods?: boolean
 * }} sink
 * @param {Pick<typeof globalThis, 'setTimeout' | 'clearTimeout'>} [timers]
 */
function createLimitsUploadBatcher(sink, timers = globalThis) {
  /** @type {{ value: RecordValue, revision?: number, resolve: (outcome?: unknown) => void, reject: (error: unknown) => void } | null} */
  let pending = null;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let quietTimer;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let deadlineTimer;
  let stopped = false;
  let nextRevision = 0;
  let highestRevision = Number.NEGATIVE_INFINITY;

  function takePending() {
    timers.clearTimeout(quietTimer);
    timers.clearTimeout(deadlineTimer);
    quietTimer = undefined;
    deadlineTimer = undefined;
    const entry = pending;
    pending = null;
    return entry;
  }

  async function sendPending() {
    const entry = takePending();
    if (!entry) return;
    try {
      entry.resolve(await sink.enqueue(entry.value, entry.revision));
    } catch (error) {
      entry.reject(error);
    }
  }

  /** @param {RecordValue} value @param {number} [revision] @param {boolean} [deferUpload] */
  function enqueue(value, revision, deferUpload = false) {
    if (stopped) return Promise.resolve();
    const parsed = Number(revision);
    const resolvedRevision = Number.isFinite(parsed) ? parsed : ++nextRevision;
    nextRevision = Math.max(nextRevision, resolvedRevision);
    if (resolvedRevision < highestRevision) return Promise.resolve();
    highestRevision = resolvedRevision;
    if (!deferUpload) {
      takePending()?.resolve();
      return sink.enqueue(value, resolvedRevision);
    }
    return new Promise((resolve, reject) => {
      pending?.resolve();
      pending = { value, revision: resolvedRevision, resolve, reject };
      timers.clearTimeout(quietTimer);
      quietTimer = timers.setTimeout(sendPending, QUIET_MS);
      deadlineTimer ??= timers.setTimeout(sendPending, MAX_WAIT_MS);
    });
  }

  return {
    ...(sink.readOnlyPeriods === true ? { readOnlyPeriods: true } : {}),
    enqueue,
    async flush() {
      await sendPending();
      await sink.flush();
    },
    stop() {
      stopped = true;
      takePending()?.resolve();
      sink.stop();
    }
  };
}

module.exports = { createLimitsUploadBatcher };
