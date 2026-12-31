// @ts-check
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { copilotHomeDir } = require('../../clientSources');
const { isSafeSessionId } = require('../../sessionFiles');
const { RUNNING_WINDOW_MS } = require('../../sessionLive');

const BLOCK_BYTES = 64 * 1024;
const MAX_TAIL_BYTES = 8 * 1024 * 1024;

/** @param {Buffer} line */
function parseEvent(line) {
  if (!line.length) return;
  try { return JSON.parse(line.toString('utf8')); } catch { return; }
}

/** @param {number} fd @param {number} offset @param {number} length */
function readBlock(fd, offset, length) {
  const bytes = Buffer.allocUnsafe(length);
  if (fs.readSync(fd, bytes, 0, length, offset) !== length) throw new Error('Incomplete Copilot journal read');
  return bytes;
}

// Search backwards so a usage checkpoint or hook after a turn cannot reopen
// it. Keep offsets across blocks instead of buffering multi-MiB tool output.
/** @param {number} fd @param {number} size @param {Buffer} head */
function latestTurnEnded(fd, size, head) {
  const floor = Math.max(0, size - MAX_TAIL_BYTES);
  let lineEnd = size;
  for (let offset = size; offset > floor;) {
    const length = Math.min(BLOCK_BYTES, offset - floor);
    offset -= length;
    const bytes = offset === 0 ? head.subarray(0, length) : readBlock(fd, offset, length);
    let cursor = length;
    while (cursor > 0) {
      cursor = bytes.lastIndexOf(0x0a, cursor - 1);
      if (cursor < 0 && offset > 0) break;
      const start = offset + cursor + 1;
      const end = lineEnd;
      lineEnd = start - 1;
      if (end === start || end - start > BLOCK_BYTES) continue;
      const line = end <= offset + length
        ? bytes.subarray(cursor + 1, end - offset) : readBlock(fd, start, end - start);
      const event = parseEvent(line);
      // Subagent events and replay copies share the main session's journal.
      if (event?.agentId || event?.data?.parentToolCallId || event?.checkpoint === true) continue;
      switch (event?.type) {
        case 'assistant.turn_start': return false;
        case 'assistant.turn_end':
        case 'abort':
        case 'session.shutdown': return true;
      }
    }
  }
}

/** @param {string} root @param {string} id */
function readTurnEnded(root, id) {
  const file = path.join(root, id, 'events.jsonl');
  let fd;
  try {
    // Older CLI versions used a flat file. Tokscale gives the session.start
    // ID precedence over the path when the journal declares one.
    fd = fs.openSync(fs.existsSync(file) ? file : path.join(root, id + '.jsonl'), 'r');
    const { size } = fs.fstatSync(fd);
    const head = readBlock(fd, 0, Math.min(size, BLOCK_BYTES));
    const newline = head.indexOf(0x0a);
    const first = parseEvent(newline < 0 ? head : head.subarray(0, newline));
    const declared = first?.type === 'session.start' && first.data?.sessionId;
    if (typeof declared === 'string' && declared.trim() && declared.trim() !== id) return;
    return latestTurnEnded(fd, size, head);
  } catch {
    // Other Copilot sources have no CLI journal. Keep the recency fallback.
    return;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* best effort */ }
    }
  }
}

/**
 * @param {Set<string>} sessionIds
 * @param {{
 *   home: string, now: number, deps: { env?: NodeJS.ProcessEnv, scopedHome?: boolean, platform?: NodeJS.Platform },
 *   periods: Record<string, { sessions?: Record<string, { lastUsedAt: string, turnEnded?: boolean }> }>,
 *   metadata: Map<string, { turnEnded?: boolean }>
 * }} context
 */
function resolveSessionMetadata(sessionIds, { home, deps, now, periods, metadata }) {
  const root = path.join(copilotHomeDir(home, deps.scopedHome ? {} : deps.env, deps.platform), 'session-state');
  const result = new Map();
  const scans = Object.values(periods);
  for (const id of sessionIds) {
    const key = 'copilot:' + id;
    if (!isSafeSessionId(id)) continue;
    const recent = scans.some(period => {
      const row = period?.sessions?.[key];
      return row && Date.parse(row.lastUsedAt) >= now - RUNNING_WINDOW_MS;
    });
    if (!recent) continue;

    const turnEnded = readTurnEnded(root, id);
    if (turnEnded !== undefined) {
      result.set(id, { turnEnded });
    } else if (typeof metadata.get(key)?.turnEnded === 'boolean'
      || scans.some(period => typeof period?.sessions?.[key]?.turnEnded === 'boolean')) {
      // Clear a progress reading or a retained partition when the evidence disappears.
      result.set(id, {});
    }
  }
  return result;
}

module.exports = { resolveSessionMetadata };
