// @ts-check
'use strict';

const { acceptedUsageOf, modelDisplayNameOf, readCatpawConversationMessages } = require('./db');

// CatPaw has no transcript file with usage in it — the `~/.catpaw/projects`
// JSONL carries the conversation but no token buckets — so the detail view
// reads the account database the scan already accountable to, in the same
// `ui_sdk_messages` order the client renders. A user row is the prompt
// boundary, each usage-bearing assistant row is one turn, and a tool row's
// name rides the next turn the way the Codex reader carries pending calls.

const MAX_TEXT_LENGTH = 8192;

/** @param {unknown} content */
function promptTextOf(content) {
  if (typeof content === 'string') return content.replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT_LENGTH);
  if (!Array.isArray(content)) return '';
  const text = content
    .filter((part) => part && (part.type === 'text' || part.type === 'input_text') && typeof part.text === 'string')
    .map((part) => part.text)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.slice(0, MAX_TEXT_LENGTH);
}

/**
 * @param {{ sessionId: string, home?: string, env?: NodeJS.ProcessEnv, useEnvRoots?: boolean, deps?: Record<string, any> }} args
 * @returns {{ found: boolean, events: any[], error?: string }}
 */
function readCatpawSessionEvents({ sessionId, home, env, useEnvRoots, deps = {} }) {
  let messages;
  try {
    messages = readCatpawConversationMessages(sessionId, {
      home,
      deps: { ...deps, env: useEnvRoots === false ? {} : (deps.env ?? env) }
    });
  } catch (_) {
    return { found: false, events: [], error: 'read-failed' };
  }
  if (!messages.found) return { found: false, events: [] };
  /** @type {any[]} */
  const events = [];
  /** @type {string[]} */
  const pendingTools = [];
  for (const row of messages.rows) {
    const timestamp = row.ms > 0 ? new Date(row.ms).toISOString() : '';
    if (row.role === 'user') {
      const text = promptTextOf(row.payload?.content);
      if (text) events.push({ kind: 'prompt', timestamp, text });
      continue;
    }
    if (row.role === 'tool') {
      const name = typeof row.payload?.toolName === 'string' ? row.payload.toolName.trim() : '';
      if (name) pendingTools.push(name);
      continue;
    }
    if (row.role !== 'assistant') continue;
    const usage = acceptedUsageOf(row.payload);
    if (!usage) continue;
    /** @type {any} */
    const turn = {
      kind: 'turn',
      timestamp,
      tokens: {
        input: usage.input,
        output: usage.output,
        cacheRead: usage.cacheRead,
        cacheWrite: usage.cacheWrite,
        reasoning: 0,
        total: usage.input + usage.output + usage.cacheRead + usage.cacheWrite
      },
      tokensAvailable: true,
      tools: [...pendingTools]
    };
    pendingTools.length = 0;
    const model = modelDisplayNameOf(row.payload);
    if (model) turn.model = model;
    const reply = typeof row.payload?.content === 'string' ? row.payload.content.trim() : '';
    if (reply) turn.replyText = reply.slice(0, MAX_TEXT_LENGTH);
    events.push(turn);
  }
  if (pendingTools.length) {
    const lastTurn = [...events].reverse().find((event) => event.kind === 'turn');
    if (lastTurn) lastTurn.tools = [...lastTurn.tools, ...pendingTools];
    else events.push({
      kind: 'turn',
      timestamp: '',
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 },
      tokensAvailable: false,
      tools: [...pendingTools]
    });
  }
  return { found: events.length > 0, events };
}

module.exports = { promptTextOf, readCatpawSessionEvents };
