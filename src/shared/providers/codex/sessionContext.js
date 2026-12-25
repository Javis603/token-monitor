'use strict';

/**
 * Codex reports its own context window, so this reader never estimates one.
 *
 * Every turn appends a `token_count` event to the rollout transcript carrying
 * `info.model_context_window` (the window Codex is actually running with, which
 * is a per-session fact — `config.toml` can raise it, so a model-name table
 * would be wrong for exactly the sessions users care about) and
 * `info.last_token_usage` (the most recent request's usage, i.e. what the
 * window currently holds). `total_token_usage` beside it is the session's
 * cumulative spend and is deliberately not used here: it exceeds the window on
 * any long session.
 *
 * Codex's own TUI subtracts a fixed baseline allowance from both sides before
 * turning this into a percentage, so its "% left" reads a little lower than
 * the raw ratio here. We report what the transcript states and let the UI
 * derive the ratio, rather than reproducing an undocumented constant that
 * would silently rot.
 */

const fs = require('node:fs');
const { isCompressedCodexTranscript, readCompressedCodexTranscript } = require('./transcript');
const { normalizeSessionContext } = require('../../sessionContext');
const { normalizeReasoningEffort } = require('../../sessionLive');

const TAIL_READ_BUDGETS = [256 * 1024, 1024 * 1024];
const TURN_READ_MAX_BYTES = 8 * 1024 * 1024;
const MAX_METADATA_LINE_BYTES = 64 * 1024;
const MAX_PENDING_INPUT_CALLS = 32;
// Append-only reads run for every active rollout on every watch tick. The
// consumed bytes are never retained (trailing state is copied), so one shared
// 256 KiB chunk avoids a constant buffer stream in the usage worker.
const APPEND_READ_BUFFER = Buffer.alloc(TAIL_READ_BUDGETS[0]);
const stateCache = new Map();

const TURN_CONTEXT_MARKER = Buffer.from('turn_context');
const TOKEN_COUNT_MARKER = Buffer.from('token_count');
const TASK_COMPLETE_MARKER = Buffer.from('task_complete');
const TURN_ABORTED_MARKER = Buffer.from('turn_aborted');
const TASK_STARTED_MARKER = Buffer.from('task_started');
const REQUEST_USER_INPUT_MARKER = Buffer.from('request_user_input');
const FUNCTION_CALL_OUTPUT_MARKER = Buffer.from('function_call_output');
const UNICODE_ESCAPE_MARKER = Buffer.from('\\u');

const TURN_CONTEXT_RE = /"type"\s*:\s*"turn_context"/;
const ROOT_TURN_CONTEXT_RE = /^\s*\{\s*(?:"timestamp"\s*:\s*"(?:\\.|[^"\\])*"\s*,\s*)?(?:"ordinal"\s*:\s*(?:0|[1-9]\d*)\s*,\s*)?"type"\s*:\s*"turn_context"\s*[,}]/;
const TURN_BOUNDARY_RE = /"type"\s*:\s*"(?:task_complete|task_started|turn_aborted)"/;
const TURN_BOUNDARY_MARKERS = [TASK_COMPLETE_MARKER, TASK_STARTED_MARKER, TURN_ABORTED_MARKER];

function contextFromInfo(info) {
  const usage = info.last_token_usage || info.lastTokenUsage;
  return normalizeSessionContext({
    contextTokens: usage && typeof usage === 'object'
      ? (usage.total_tokens ?? usage.totalTokens) : 0,
    contextWindow: info.model_context_window ?? info.modelContextWindow ?? info.context_window ?? info.contextWindow
  });
}

function mightAffectState(line, state, inContextWindow) {
  if (inContextWindow && (line.includes(TOKEN_COUNT_MARKER) || line.includes(TURN_CONTEXT_MARKER))) return true;
  if (line.includes(TASK_COMPLETE_MARKER)
    || line.includes(TASK_STARTED_MARKER)
    || line.includes(TURN_ABORTED_MARKER)
    || line.includes(REQUEST_USER_INPUT_MARKER)) return true;
  if (state.pendingInputCalls.size > 0 && line.includes(FUNCTION_CALL_OUTPUT_MARKER)) return true;
  return line.includes(UNICODE_ESCAPE_MARKER);
}

function isJsonWhitespace(byte) {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

function matchesTypeKeyBeforeMarker(bytes, pos, markerLength) {
  if (pos < 8 || bytes[pos - 1] !== 0x22 || pos + markerLength >= bytes.length || bytes[pos + markerLength] !== 0x22) {
    return false;
  }
  let i = pos - 2;
  while (i >= 0 && isJsonWhitespace(bytes[i])) i -= 1;
  if (i < 6 || bytes[i] !== 0x3a) return false; // ':'
  i -= 1;
  while (i >= 0 && isJsonWhitespace(bytes[i])) i -= 1;
  return i >= 5
    && bytes[i] === 0x22
    && bytes[i - 1] === 0x65 // 'e'
    && bytes[i - 2] === 0x70 // 'p'
    && bytes[i - 3] === 0x79 // 'y'
    && bytes[i - 4] === 0x74 // 't'
    && bytes[i - 5] === 0x22;
}

function hasTurnBoundaryInBuffer(bytes, nextHead) {
  if (nextHead && nextHead.length > 0) {
    const seam = Buffer.concat([bytes.subarray(Math.max(0, bytes.length - 128)), nextHead]);
    if (TURN_BOUNDARY_RE.test(seam.toString('utf8'))) return true;
  }
  for (const marker of TURN_BOUNDARY_MARKERS) {
    let pos = bytes.lastIndexOf(marker);
    while (pos !== -1) {
      if (matchesTypeKeyBeforeMarker(bytes, pos, marker.length)) return true;
      pos = pos > 0 ? bytes.lastIndexOf(marker, pos - 1) : -1;
    }
  }
  return false;
}

function scanColdBufferBackward(state, bytes, baseOffset, contextStart, dropFirstLine) {
  let haveBoundary = false;
  let haveContext = false;
  let haveEffort = false;
  let haveModel = false;
  const postBoundaryInputEvents = [];

  const inspectLine = (line, position) => {
    const inContextWindow = position >= contextStart;
    if (!inContextWindow && haveBoundary && haveEffort) return true;

    let lineSetsModel = false;
    let lineModel = null;
    let lineSetsEffort = false;
    let lineEffort = null;

    if (inContextWindow && (!haveEffort || !haveModel) && line.length > 0) {
      const head = line.length > 512 ? line.subarray(0, 512) : line;
      if (head.includes(TURN_CONTEXT_MARKER)) {
        const prefix = head.toString('utf8');
        if (!haveEffort && TURN_CONTEXT_RE.test(prefix)) {
          lineSetsEffort = true;
          lineEffort = null;
        }
        if (!haveModel && ROOT_TURN_CONTEXT_RE.test(prefix)) {
          lineSetsModel = true;
          lineModel = null;
        }
      }
    }

    if (line.length > 0 && line.length <= MAX_METADATA_LINE_BYTES) {
      const needTurnCtx = inContextWindow && (!haveEffort || !haveModel);
      const needContext = inContextWindow && !haveContext;
      const needBoundary = !haveBoundary;
      const needStarted = !haveBoundary || !haveEffort;
      const relevant = (needContext && line.includes(TOKEN_COUNT_MARKER))
        || (needTurnCtx && line.includes(TURN_CONTEXT_MARKER))
        || (needStarted && line.includes(TASK_STARTED_MARKER))
        || (needBoundary && (
          line.includes(TASK_COMPLETE_MARKER)
          || line.includes(TURN_ABORTED_MARKER)
          || line.includes(REQUEST_USER_INPUT_MARKER)
          || line.includes(FUNCTION_CALL_OUTPUT_MARKER)
        ))
        || line.includes(UNICODE_ESCAPE_MARKER);
      if (relevant) {
        let entry;
        try { entry = JSON.parse(line.toString('utf8')); } catch (_) { entry = null; }
        if (entry && typeof entry === 'object') {
          const payload = entry.payload && typeof entry.payload === 'object' ? entry.payload : entry;
          if (entry.type === 'turn_context' && inContextWindow) {
            lineSetsModel = true;
            lineModel = typeof payload.model === 'string' ? payload.model : null;
            lineSetsEffort = true;
            lineEffort = normalizeReasoningEffort(
              Object.prototype.hasOwnProperty.call(payload, 'effort') ? payload.effort : payload.reasoning_effort
            );
          }
          if (needContext && payload.type === 'token_count' && payload.info) {
            const context = contextFromInfo(payload.info);
            if (context) {
              state.context = context;
              haveContext = true;
            }
          }
          if (payload.type === 'task_complete' || payload.type === 'turn_aborted') {
            if (!haveBoundary) {
              state.turnEnded = true;
              haveBoundary = true;
            }
          } else if (payload.type === 'task_started') {
            lineSetsEffort = true;
            lineEffort = null;
            if (!haveBoundary) {
              state.turnEnded = false;
              haveBoundary = true;
            }
          }
          if (!haveBoundary) {
            const callId = typeof payload.call_id === 'string' && payload.call_id.length <= 256
              ? payload.call_id : '';
            if (callId && payload.type === 'function_call' && payload.name === 'request_user_input') {
              postBoundaryInputEvents.push({ add: true, callId });
            } else if (callId && payload.type === 'function_call_output') {
              postBoundaryInputEvents.push({ add: false, callId });
            }
          }
        }
      }
    }

    if (lineSetsModel && !haveModel) {
      state.latestModel = lineModel;
      haveModel = true;
    }
    if (lineSetsEffort && !haveEffort) {
      state.reasoningEffort = lineEffort;
      haveEffort = true;
    }
    return inContextWindow
      ? (haveBoundary && haveContext && haveEffort && haveModel)
      : (haveBoundary && haveEffort);
  };

  const lastNewline = bytes.lastIndexOf(0x0a);
  if (lastNewline === -1) {
    if (dropFirstLine) {
      state.trailing = Buffer.alloc(0);
      state.droppingLine = true;
      return;
    }
    if (bytes.length > MAX_METADATA_LINE_BYTES) {
      state.trailing = Buffer.alloc(0);
      state.droppingLine = true;
    } else {
      state.trailing = Buffer.from(bytes);
      state.droppingLine = false;
    }
    inspectLine(bytes, baseOffset);
  } else {
    const tailLine = bytes.subarray(lastNewline + 1);
    if (tailLine.length > MAX_METADATA_LINE_BYTES) {
      state.trailing = Buffer.alloc(0);
      state.droppingLine = true;
    } else {
      state.trailing = Buffer.from(tailLine);
      state.droppingLine = false;
    }
    let done = inspectLine(tailLine, baseOffset + lastNewline + 1);
    let cursor = lastNewline;
    while (!done && cursor > 0) {
      const prevNewline = bytes.lastIndexOf(0x0a, cursor - 1);
      if (prevNewline === -1 && dropFirstLine) break;
      const lineStart = prevNewline === -1 ? 0 : prevNewline + 1;
      done = inspectLine(bytes.subarray(lineStart, cursor), baseOffset + lineStart);
      cursor = prevNewline === -1 ? 0 : prevNewline;
    }
  }

  for (let i = postBoundaryInputEvents.length - 1; i >= 0; i -= 1) {
    const event = postBoundaryInputEvents[i];
    if (event.add) {
      if (state.pendingInputCalls.size < MAX_PENDING_INPUT_CALLS) state.pendingInputCalls.add(event.callId);
    } else {
      state.pendingInputCalls.delete(event.callId);
    }
  }
}

function applyLine(state, line, position, contextStart) {
  const inContextWindow = position >= contextStart;
  // An unreadable new configuration cannot leave the previous turn's badge.
  // Only inspect the bounded record prefix; never decode large tool output.
  if (inContextWindow && line.length > 0) {
    const head = line.length > 512 ? line.subarray(0, 512) : line;
    if (head.includes(TURN_CONTEXT_MARKER)) {
      const prefix = head.toString('utf8');
      if (TURN_CONTEXT_RE.test(prefix)) state.reasoningEffort = null;
      // Codex writes type first or after timestamp and an optional root ordinal:
      // a bounded-out configuration invalidates the model; nested tool data cannot.
      if (ROOT_TURN_CONTEXT_RE.test(prefix)) state.latestModel = null;
    }
  }
  // Metadata records are small; never decode arbitrarily large tool output.
  if (!line.length || line.length > MAX_METADATA_LINE_BYTES) return;
  if (!mightAffectState(line, state, inContextWindow)) return;
  let entry;
  try { entry = JSON.parse(line.toString('utf8')); } catch (_) { return; }
  if (!entry || typeof entry !== 'object') return;
  const payload = entry.payload && typeof entry.payload === 'object' ? entry.payload : entry;
  if (entry.type === 'turn_context' && inContextWindow) {
    state.latestModel = typeof payload.model === 'string' ? payload.model : null;
    state.reasoningEffort = normalizeReasoningEffort(
      Object.prototype.hasOwnProperty.call(payload, 'effort') ? payload.effort : payload.reasoning_effort
    );
  }
  if (payload.type === 'token_count' && payload.info && inContextWindow) {
    const context = contextFromInfo(payload.info);
    if (context) state.context = context;
  }
  if (payload.type === 'task_complete' || payload.type === 'turn_aborted') {
    state.turnEnded = true;
    state.pendingInputCalls.clear();
  } else if (payload.type === 'task_started') {
    state.reasoningEffort = null;
    state.turnEnded = false;
    state.pendingInputCalls.clear();
  }
  // Track protocol identity only. Error results retire a request just like an
  // answer; neither question text nor collaboration mode determines waiting.
  const callId = typeof payload.call_id === 'string' && payload.call_id.length <= 256
    ? payload.call_id : '';
  if (callId && payload.type === 'function_call' && payload.name === 'request_user_input') {
    if (state.pendingInputCalls.size < MAX_PENDING_INPUT_CALLS) state.pendingInputCalls.add(callId);
  } else if (callId && payload.type === 'function_call_output') {
    state.pendingInputCalls.delete(callId);
  }
}

function consumeBytes(state, chunk, start, contextStart) {
  const prefix = state.trailing;
  const bytes = prefix.length ? Buffer.concat([prefix, chunk]) : chunk;
  const base = start - prefix.length;
  let lineStart = 0;
  let newline = bytes.indexOf(0x0a, lineStart);
  while (newline !== -1) {
    if (!state.droppingLine) applyLine(state, bytes.subarray(lineStart, newline), base + lineStart, contextStart);
    state.droppingLine = false;
    lineStart = newline + 1;
    newline = bytes.indexOf(0x0a, lineStart);
  }
  const remainder = bytes.subarray(lineStart);
  if (state.droppingLine || remainder.length > MAX_METADATA_LINE_BYTES) {
    if (!state.droppingLine) applyLine(state, remainder, base + lineStart, contextStart);
    state.trailing = Buffer.alloc(0);
    state.droppingLine = true;
  } else state.trailing = Buffer.from(remainder);
}

// Context, turn state and reasoning effort share one decoded index.
// Append-only updates read only new bytes and retain the prior session state.
function readCodexSessionState(filePath, deps = {}) {
  const cache = deps.cache || stateCache;
  const fsApi = deps.fs || fs;
  let fd;
  try {
    const exact = fsApi.statSync(filePath, { bigint: true });
    const stat = { size: Number(exact.size), mtimeMs: Number(exact.mtimeNs) / 1e6 };
    // Windows file IDs exceed 2^53, so a numeric ino can round a replacement
    // onto the old file's identity and turn a rewrite into a bogus append.
    const identity = `${exact.dev}:${exact.ino}`;
    const cached = cache.get(filePath);
    if (cached?.identity === identity && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) return cached;
    const compressed = isCompressedCodexTranscript(filePath);
    const appendOnly = !compressed && cached?.identity === identity && stat.size > cached.size;
    const state = appendOnly ? { ...cached, pendingInputCalls: new Set(cached.pendingInputCalls) }
      : { context: null, turnEnded: undefined, pendingInputCalls: new Set(), trailing: Buffer.alloc(0), droppingLine: false };
    if (compressed) {
      const bytes = readCompressedCodexTranscript(filePath, deps);
      const start = Math.max(0, bytes.length - TURN_READ_MAX_BYTES);
      const contextStart = Math.max(0, bytes.length - TAIL_READ_BUDGETS[1]);
      scanColdBufferBackward(state, bytes.subarray(start), start, contextStart, start > 0);
      Object.assign(state, { identity, size: stat.size, mtimeMs: stat.mtimeMs,
        waitingForInput: state.turnEnded !== true && state.pendingInputCalls.size > 0 });
      if (cache.size >= 512 && !cache.has(filePath)) cache.delete(cache.keys().next().value);
      cache.set(filePath, state);
      return state;
    }
    fd = fsApi.openSync(filePath, 'r');
    let start;
    const chunks = [];
    if (appendOnly) {
      start = cached.size;
    } else {
      // Widen only for an absent turn boundary. Each earlier segment is read
      // once; context and effort still use the newest 1 MiB only.
      start = stat.size;
      let boundaryFound = false;
      while (start > 0 && stat.size - start < TURN_READ_MAX_BYTES) {
        const length = Math.min(chunks.length ? TAIL_READ_BUDGETS[0] : TAIL_READ_BUDGETS[1], start);
        start -= length;
        const bytes = Buffer.allocUnsafe(length);
        const read = fsApi.readSync(fd, bytes, 0, length, start);
        if (read !== length) throw new Error('Incomplete transcript read');
        chunks.unshift(bytes);
        boundaryFound = boundaryFound || hasTurnBoundaryInBuffer(bytes, chunks[1]?.subarray(0, 128));
        if (stat.size - start >= TAIL_READ_BUDGETS[1] && boundaryFound) break;
      }
    }
    const contextStart = appendOnly ? 0 : Math.max(0, stat.size - TAIL_READ_BUDGETS[1]);
    if (appendOnly) {
      let position = start;
      while (position < stat.size) {
        const length = Math.min(TAIL_READ_BUDGETS[0], stat.size - position);
        const read = fsApi.readSync(fd, APPEND_READ_BUFFER, 0, length, position);
        if (read !== length) throw new Error('Incomplete transcript read');
        consumeBytes(state, APPEND_READ_BUFFER.subarray(0, read), position, contextStart);
        position += length;
      }
      // A complete final record without a newline is valid. Keep its bytes so
      // a later append can finish a partial record.
      if (!state.droppingLine) applyLine(state, state.trailing, stat.size - state.trailing.length, contextStart);
    } else {
      const combined = chunks.length === 1
        ? chunks[0]
        : chunks.length === 0
          ? Buffer.alloc(0)
          : Buffer.concat(chunks);
      scanColdBufferBackward(state, combined, start, contextStart, start > 0);
    }
    Object.assign(state, { identity, size: stat.size, mtimeMs: stat.mtimeMs,
      waitingForInput: state.turnEnded !== true && state.pendingInputCalls.size > 0 });
    if (cache.size >= 512 && !cache.has(filePath)) cache.delete(cache.keys().next().value);
    cache.set(filePath, state);
    return state;
  } catch (_) {
    return {};
  } finally {
    if (fd !== undefined) { try { fsApi.closeSync(fd); } catch (_) {} }
  }
}

function readCodexSessionContext(filePath, deps = {}) {
  return readCodexSessionState(filePath, deps).context || null;
}

function readCodexTurnEnded(filePath, deps = {}) {
  return readCodexSessionState(filePath, deps).turnEnded;
}

module.exports = { TAIL_READ_BUDGETS, readCodexSessionState, readCodexSessionContext, readCodexTurnEnded };
