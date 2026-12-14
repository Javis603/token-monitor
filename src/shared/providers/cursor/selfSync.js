'use strict';

// Cursor's tokscale cache is self-synced the same way antigravity's is, but the
// spawn itself already belongs to providers/cursor/auth — it needs the signed
// session, not a bare binary. What is left here is the part the collector used
// to own: deciding whether this tick may sync at all, and recording the outcome
// against the shared allowance.

const { abortReason, throwIfAborted } = require('../../abortSignal');
const { classifyClientSyncDetailCode } = require('../../clientHealth');
const { normalizeClientsCsv } = require('../../clientTracking');
const cursorAuth = require('./auth');

function legacyWarningsOnly(error) {
  // The CLI joins account warnings with "; " and uses the same separator
  // inside each legacy warning. Keep that suffix attached to its message.
  return error.split(/; (?!kept Billing V2 usage)/).every(message =>
    /^(?:[^;]+: )?Cursor legacy usage [^;]+; kept Billing V2 usage$/.test(message)
  );
}

// See createAntigravitySelfSync for why the throttle is injected rather than
// created here. Both self-syncs drive the one collector-owned instance; its
// state is per client, so this is about that object's lifetime, not a budget
// cursor shares with antigravity.
function createCursorSelfSync({ selfSyncThrottle }) {
  async function maybeSyncCursor(clientsCsv, logger, options = {}) {
    throwIfAborted(options.signal);
    const enabled = new Set(normalizeClientsCsv(clientsCsv).split(',').filter(Boolean));
    if (!enabled.has('cursor')) return false;
    if (!selfSyncThrottle.claim('cursor', options.minIntervalMs)) return false;
    const attempt = selfSyncThrottle.beginAttempt('cursor');
    const cancelAttempt = () => selfSyncThrottle.cancelAttempt('cursor', attempt);
    options.signal?.addEventListener('abort', cancelAttempt, { once: true });
    if (options.signal?.aborted) cancelAttempt();
    try {
      const result = await cursorAuth.runCursorSync({
        discover: true,
        onCursorLoginChanged: options.onCursorLoginChanged,
        backfill: options.backfill === true,
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? (options.explicit === true
          ? cursorAuth.CURSOR_EXPLICIT_SYNC_TIMEOUT_MS : cursorAuth.CURSOR_BACKGROUND_SYNC_TIMEOUT_MS),
        terminationOptions: options.terminationOptions,
        onTerminationUnconfirmed: options.onTerminationUnconfirmed
      });
      // Tokscale reports success if any account synced. Only legacy API
      // warnings that explicitly retain V2 usage can safely end a backfill.
      if (options.backfill && result?.synced && result.error && !legacyWarningsOnly(result.error)) {
        options.onBackfillPending?.();
      }
      selfSyncThrottle.completeAttempt('cursor', attempt, false);
    } catch (err) {
      if (options.signal?.aborted) {
        cancelAttempt();
        throw abortReason(options.signal);
      }
      if (typeof logger === 'function') logger(`cursor sync failed: ${err.message}`);
      selfSyncThrottle.completeAttempt('cursor', attempt, true, '', {
        failureStage: err?.syncFailureStage,
        detailCode: err?.syncDetailCode || classifyClientSyncDetailCode({ client: 'cursor', text: err?.message }),
        exitCode: err?.syncExitCode
      });
      options.onFailure?.('cursor');
    } finally {
      options.signal?.removeEventListener('abort', cancelAttempt);
    }
    return true;
  }

  return { maybeSyncCursor };
}

module.exports = { createCursorSelfSync };
