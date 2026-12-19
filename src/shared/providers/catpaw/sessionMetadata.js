// @ts-check
'use strict';

const os = require('node:os');
const path = require('node:path');
const { shouldReadSessionContext } = require('../../sessionContext');
const { findSessionFiles } = require('../../sessionFiles');
const { factsBySessionId, parseCatpawSessionId } = require('./db');
const { readCatPawSessionContexts } = require('./sessionContext');

// The scan reports neither a title, a project, nor the model a reply actually
// used. The title and the newest reply's display name live in the account
// database (`sessions.extra`, the newest assistant payload); the project path
// is the `cwd` CatPaw writes on every line of `~/.catpaw/projects/<slug>/<id>.jsonl`,
// resolved through the shared file helper so a CatPaw session groups with the
// same directory's sessions from other clients. Live context occupancy keeps
// its recency gate and rides along only for sessions still worth reading.

/**
 * @param {Iterable<string>} sessionIds
 * @param {Record<string, any>} [context]
 * @returns {Map<string, Record<string, any>>}
 */
function resolveSessionMetadata(sessionIds, context = {}) {
  const result = new Map();
  const home = context.home || os.homedir();
  /** @type {Array<{ sessionId: string, conversationId: string, dbKey: string }>} */
  const wanted = [];
  const liveIds = [];
  for (const sessionId of sessionIds || []) {
    const parsed = parseCatpawSessionId(String(sessionId || ''));
    if (!parsed) continue;
    wanted.push({ sessionId: String(sessionId), ...parsed });
    const key = `catpaw:${sessionId}`;
    const live = Object.values(context.periods || {}).some((period) => (
      shouldReadSessionContext(period?.sessions?.[key]?.lastUsedAt || period?.sessions?.[key]?.startedAt, context.now)
    ));
    if (live) liveIds.push(String(sessionId));
  }
  if (!wanted.length) return result;

  const facts = factsBySessionId(wanted, { home, deps: context.deps });
  const files = typeof context.fileSessionMetadata === 'function'
    ? findSessionFiles(path.join(home, '.catpaw', 'projects'), wanted.map((item) => item.conversationId))
    : new Map();
  for (const item of wanted) {
    /** @type {Record<string, any>} */
    const meta = {};
    const filePath = files.get(item.conversationId);
    if (filePath) Object.assign(meta, context.fileSessionMetadata(item.conversationId, filePath, {}));
    if (!meta.startedAt) delete meta.startedAt;
    const fact = facts.get(item.sessionId);
    if (fact) {
      if (fact.title) meta.title = fact.title;
      if (fact.latestModel) meta.latestModel = fact.latestModel;
      if (fact.startedAt) meta.startedAt = fact.startedAt;
      if (fact.lastUsedAt) meta.lastUsedAt = fact.lastUsedAt;
    }
    if (Object.keys(meta).length > 0) result.set(item.sessionId, meta);
  }

  if (liveIds.length) {
    for (const [sessionId, sessionContext] of readCatPawSessionContexts(liveIds, { home, deps: context.deps })) {
      const existing = result.get(sessionId);
      result.set(sessionId, existing ? { ...existing, ...sessionContext } : sessionContext);
    }
  }
  return result;
}

module.exports = { resolveSessionMetadata };
