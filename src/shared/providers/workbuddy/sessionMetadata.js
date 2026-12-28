'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createProjectsResolver } = require('../codebuddy/sessionMetadata');
const { cleanTitle } = require('../codebuddy/transcript');
const { shouldReadSessionContext } = require('../../sessionContext');
const { resolveSqlite, openDb } = require('../../sqliteReadOnly');
const { readWorkBuddySessionContexts } = require('./sessionContext');

// WorkBuddy writes the same transcript family as CodeBuddy Code — same record
// types, the same ai-title/custom-title/status fields, usage on the response's
// messageId — under its own projects roots. 5.5 moved the home from
// `~/.workbuddy` to `~/.workbuddy-ai` while tokscale still scans both, so both
// stay resolvable and the first hit wins.
//
// There is deliberately no extension-store fallback here: the CodeBuddy
// reader's fallback walks the VS Code extension's own Data tree, which is not
// where WorkBuddy keeps anything.
function projectsRoots({ home }) {
  return [
    path.join(home, '.workbuddy', 'projects'),
    path.join(home, '.workbuddy-ai', 'projects')
  ];
}

const resolveBaseMetadata = createProjectsResolver(projectsRoots);

// Newer WorkBuddy builds no longer mirror every session title into the
// transcript. A rename can leave an older ai-title behind, while the current
// title lives in the app database (`sessions.title`, with `custom_title` for
// a rename). Read both values back, mirroring the ZCode title reader's cache:
// one primary-key lookup per id, re-queried when the database (or its -wal)
// fingerprint changes, since a rename is a mutable fact.
const dbTitleCache = new Map();

function fileStamp(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return `${stat.size}:${stat.mtimeMs}`;
  } catch (_) {
    return '';
  }
}

function databaseStamp(dbPath) {
  const main = fileStamp(dbPath);
  return main ? `${main}|${fileStamp(`${dbPath}-wal`)}` : '';
}

function readDbTitles(dbPath, sqliteMod, wantedIds) {
  let db;
  try {
    db = openDb(dbPath, sqliteMod);
    const columns = new Set(
      db.prepare('PRAGMA table_info(sessions)').all().map((column) => String(column.name))
    );
    if (!columns.has('id') || !columns.has('title')) return { supported: false, titles: new Map(), misses: new Set() };
    const hasCustomTitle = columns.has('custom_title');
    const statement = db.prepare(hasCustomTitle
      ? 'SELECT title, custom_title FROM sessions WHERE id = ?'
      : 'SELECT title FROM sessions WHERE id = ?');
    const titles = new Map();
    const misses = new Set();
    for (const id of wantedIds) {
      const row = statement.get(id);
      if (row === undefined) { misses.add(id); continue; }
      titles.set(id, {
        title: cleanTitle(row.title),
        customTitle: hasCustomTitle ? cleanTitle(row.custom_title) : ''
      });
    }
    return { supported: true, titles, misses };
  } catch (_) {
    return null;
  } finally {
    try { db?.close(); } catch (_) {}
  }
}

function readWorkBuddyDbTitles(sessionIds, context = {}) {
  const titles = new Map();
  let remaining = [...sessionIds];
  if (!remaining.length) return titles;
  const deps = context.deps || {};
  const sqliteMod = resolveSqlite(deps);
  if (typeof sqliteMod?.DatabaseSync !== 'function') return titles;
  const home = context.home || os.homedir();
  const cache = deps.workbuddyDbTitleCache || dbTitleCache;
  for (const dir of ['.workbuddy-ai', '.workbuddy']) {
    if (!remaining.length) break;
    const dbPath = path.join(home, dir, 'workbuddy.db');
    const stamp = databaseStamp(dbPath);
    if (!stamp) continue;
    let cached = cache.get(dbPath);
    if (cached?.stamp !== stamp) {
      cached = { stamp, titles: new Map(), misses: new Set(), supported: null };
    }
    if (cached.supported !== false) {
      const wanted = remaining.filter((id) => !cached.titles.has(id) && !cached.misses.has(id));
      if (wanted.length > 0) {
        const read = readDbTitles(dbPath, sqliteMod, wanted);
        if (read) {
          cached.supported = read.supported;
          for (const [id, title] of read.titles) cached.titles.set(id, title);
          for (const id of read.misses) cached.misses.add(id);
        }
      }
    }
    cache.set(dbPath, cached);
    remaining = remaining.filter((id) => {
      const stored = cached.titles.get(id);
      if (!stored) return true;
      titles.set(id, stored);
      // An existing row settles the id even when both title fields are empty:
      // an older home's stale row must not resurrect a title the user cleared.
      return false;
    });
  }
  return titles;
}

function resolveSessionMetadata(sessionIds, context = {}) {
  const wanted = sessionIds instanceof Set ? sessionIds : new Set(sessionIds || []);
  const result = resolveBaseMetadata(wanted, context);
  for (const [sessionId, stored] of readWorkBuddyDbTitles(wanted, context)) {
    const existing = result.get(sessionId);
    // A non-empty custom title is WorkBuddy's current rename, including when
    // an older ai-title remains in the transcript. The generated database
    // title is only a fallback for transcripts that carry no title record.
    const title = stored.customTitle || (!existing?.title && stored.title);
    if (title) result.set(sessionId, existing ? { ...existing, title } : { title });
  }
  const liveIds = [];
  for (const sessionId of wanted) {
    const meta = result.get(sessionId);
    const key = `workbuddy:${sessionId}`;
    const live = shouldReadSessionContext(meta?.lastUsedAt || meta?.startedAt, context.now)
      || Object.values(context.periods || {}).some((period) => (
        shouldReadSessionContext(period?.sessions?.[key]?.lastUsedAt || period?.sessions?.[key]?.startedAt, context.now)
      ));
    if (live) liveIds.push(sessionId);
  }
  if (!liveIds.length) return result;

  for (const [sessionId, sessionContext] of readWorkBuddySessionContexts(liveIds, { home: context.home, deps: context.deps })) {
    const existing = result.get(sessionId);
    result.set(sessionId, existing ? { ...existing, ...sessionContext } : sessionContext);
  }
  return result;
}

module.exports = {
  resolveSessionMetadata
};
