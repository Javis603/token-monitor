// @ts-check
'use strict';

const { isArchivedSession } = require('../sessionLive');

/**
 * @typedef {{client: string, sessionId: string, nativeSessionId?: string, t3ThreadId?: string,
 *   startedAt?: string, lastUsedAt?: string, turnEnded?: boolean, waitingForInput?: boolean,
 *   native?: boolean, archived?: boolean, totalTokens?: number, liveActivity?: object}} Row
 * @typedef {{sessions?: Record<string, Row>, sessionActivity?: object}} Period
 */

/**
 * Polls need identities (including archived and cross-client T3 parents),
 * activity leases and transcript fallback. Counters only determine whether a
 * usage row takes precedence over a native-only session.
 * @param {Period} period
 */
function activityPeriod(period) {
  /** @type {Record<string, Row>} */
  const sessions = Object.create(null);
  const source = period.sessions || {};
  for (const key of Object.keys(source)) {
    const row = source[key];
    if (!row) continue;
    sessions[key] = {
      client: row.client, sessionId: row.sessionId, nativeSessionId: row.nativeSessionId,
      t3ThreadId: row.t3ThreadId, startedAt: row.startedAt, archived: isArchivedSession(row),
      native: row.native, totalTokens: row.totalTokens, lastUsedAt: row.lastUsedAt,
      turnEnded: row.turnEnded, waitingForInput: row.waitingForInput, liveActivity: row.liveActivity
    };
  }
  return { sessions, sessionActivity: period.sessionActivity };
}

/**
 * Only for consumers of activity patches. A full onUpdate fallback still
 * republishes the accounting summary. Native rows travel in the patch intact.
 * @param {{updatedAt?: string, today?: Period, month?: Period, allTime?: Period,
 *   nativeRanges?: Record<string, Period>, nativeSessions?: object}} summary
 */
function activityBaseline(summary) {
  return {
    updatedAt: summary.updatedAt,
    today: summary.today && activityPeriod(summary.today),
    month: summary.month && activityPeriod(summary.month),
    allTime: summary.allTime && activityPeriod(summary.allTime),
    nativeRanges: summary.nativeRanges && Object.fromEntries(
      Object.entries(summary.nativeRanges).map(([name, period]) => [name, activityPeriod(period)])),
    nativeSessions: summary.nativeSessions
  };
}

module.exports = { activityBaseline };
