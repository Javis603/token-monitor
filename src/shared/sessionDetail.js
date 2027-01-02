'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isCompressedCodexTranscript, readCompressedCodexTranscript } = require('./providers/codex/transcript');
const { resolveSessionFile } = require('./sessionFiles');
const {
  isUserPromptRecord,
  messageIdOf,
  usageTokens,
  buddyUsageTokens,
  userPromptText
} = require('./providers/codebuddy/transcript');
const codebuddyExtension = require('./providers/codebuddy/extension');
const { readAntigravitySessionEvents } = require('./providers/antigravity/sessionDetail');
const { readReasonixSessionEvents } = require('./providers/reasonix/sessionDetail');
const opencodeSession = require('./providers/opencode/session');
const { createLocalUsageStore } = require('./providers/codex/localUsageStore');
const PI_FORMAT_CLIENTS = new Set(['pi', 'omp', 'senpi']);

function* readTranscriptLines(filePath, transcriptFs = fs) {
  const decoded = isCompressedCodexTranscript(filePath) ? readCompressedCodexTranscript(filePath, { fs: transcriptFs }) : null;
  const fd = decoded ? undefined : transcriptFs.openSync(filePath, 'r');
  let position = 0;
  let parts = [];
  let lineBytes = 0;
  try {
    for (;;) {
      const buffer = Buffer.allocUnsafe(64 * 1024);
      const bytesRead = decoded ? decoded.copy(buffer, 0, position, position + buffer.length)
        : transcriptFs.readSync(fd, buffer, 0, buffer.length, null);
      position += bytesRead;
      if (bytesRead === 0) break;
      const chunk = buffer.subarray(0, bytesRead);
      let start = 0;
      while (start < chunk.length) {
        const newline = chunk.indexOf(10, start);
        const end = newline === -1 ? chunk.length : newline;
        lineBytes += end - start;
        // Bound each record before decoding; never silently drop oversized usage.
        if (lineBytes > 16 * 1024 * 1024) {
          throw Object.assign(new Error('Session detail record exceeds 16 MiB'), { code: 'SESSION_DETAIL_LINE_TOO_LARGE' });
        }
        parts.push(chunk.subarray(start, end));
        if (newline === -1) break;
        yield Buffer.concat(parts, lineBytes).toString('utf8');
        parts = [];
        lineBytes = 0;
        start = newline + 1;
      }
    }
    if (lineBytes) yield Buffer.concat(parts, lineBytes).toString('utf8');
  } finally {
    if (fd !== undefined) transcriptFs.closeSync(fd);
  }
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function makeTokens({ input = 0, output = 0, cacheRead = 0, cacheWrite = 0, reasoning = 0 }) {
  // `reasoning` is a subset of `output` (OpenAI/Codex report reasoning_output_tokens within
  // output_tokens), so it's informational only and must NOT be added to the total — that matches
  // how tokscale totals the session (input + output + cacheRead + cacheWrite). For Claude reasoning
  // is always 0, so this is a no-op there.
  const total = num(input) + num(output) + num(cacheRead) + num(cacheWrite);
  return { input: num(input), output: num(output), cacheRead: num(cacheRead), cacheWrite: num(cacheWrite), reasoning: num(reasoning), total };
}

function uniqueTools(tools) {
  return Array.from(new Set(tools.filter(Boolean)));
}

function cleanPromptText(text) {
  // Drop the verbose "[Image: source: /long/path.png]" reference that Claude Code emits as a
  // separate duplicate message, but KEEP the short "[Image #N]" markers the user actually sees —
  // they show that an image was attached and keep image-only prompts from vanishing.
  return String(text || '')
    .replace(/\[Image:[^\]]*\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// Slash-command blocks, interrupt notices, and other harness-injected user lines
// are not real prompts — skip them so their turns attach to the actual prompt.
function isSyntheticClaudePrompt(text) {
  const t = String(text || '').trim();
  if (!t) return false;
  if (/^\[Request interrupted/.test(t)) return true;
  if (/^Base directory for this skill:/.test(t)) return true; // superpowers skill injection
  return /^<\/?(command-name|command-message|command-args|local-command-stdout|local-command-caveat|bash-input|bash-stdout|bash-stderr|system-reminder)\b/.test(t);
}

function claudePromptText(content) {
  if (typeof content === 'string') {
    if (isSyntheticClaudePrompt(content)) return null;
    return cleanPromptText(content) || null; // empty / image-ref-only string → skip boundary
  }
  if (Array.isArray(content)) {
    if (content.some((part) => part && part.type === 'tool_result')) return null; // tool output, not a prompt
    const rawTexts = content.filter((part) => part && part.type === 'text').map((part) => String(part.text || ''));
    if (rawTexts.some(isSyntheticClaudePrompt)) return null;
    const joined = rawTexts.map(cleanPromptText).filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
    if (joined) return joined;
    // No text once the "[Image: source: …]" duplicate refs are gone:
    //   has an image part → genuine image-only prompt → keep a labelled row
    //   otherwise → text-only paste duplicate → skip so its turns fold into the real prompt
    return content.some((part) => part && part.type === 'image') ? '[image]' : null;
  }
  return null;
}

// Codex's IDE extension prepends an editor-context block; the real prompt follows
// the "## My request for Codex:" marker.
function codexPromptText(raw) {
  const text = String(raw || '');
  const marker = '## My request for Codex:';
  const idx = text.indexOf(marker);
  return cleanPromptText(idx >= 0 ? text.slice(idx + marker.length) : text);
}

function codexResponseItemPrompt(payload) {
  if (payload?.type !== 'message' || payload.role !== 'user') return null;
  const content = Array.isArray(payload.content) ? payload.content : [];
  const kinds = payload.internal_chat_message_metadata_passthrough?.content_item_kinds;
  const hasKinds = Array.isArray(kinds);
  const selected = content.filter((part, index) => !hasKinds || String(kinds[index] || '').startsWith('user.'));
  // Current Codex records injected instructions as role=user too, but gives each content item a
  // semantic kind. A message with metadata and no user.* items is context, not a prompt boundary.
  if (hasKinds && selected.length === 0) return null;
  const text = codexPromptText(selected
    .filter((part) => part?.type === 'input_text')
    .map((part) => part.text || '')
    .join('\n'));
  const imageCount = selected.filter((part) => part?.type === 'input_image').length;
  const imageMarker = imageCount > 1 ? `[${imageCount} images]` : (imageCount === 1 ? '[image]' : '');
  const audioCount = selected.filter((part) => part?.type === 'input_audio').length;
  const audioMarker = audioCount > 1 ? `[${audioCount} audio clips]` : (audioCount === 1 ? '[audio]' : '');
  return [imageMarker, audioMarker, text].filter(Boolean).join(' ') || null;
}

function reportsClaudeCacheSplit(usage) {
  return usage.cache_read_input_tokens != null || usage.cache_creation_input_tokens != null;
}

// Matches tokscale's duplicate merge: the largest count wins per field, except that `input_tokens`
// without cache keys is the whole prompt, so a line that reports the cache split supersedes it.
function mergeClaudeUsage(merged, next) {
  const largest = (key) => Math.max(num(merged[key]), num(next[key]));
  const mergedSplit = reportsClaudeCacheSplit(merged);
  const nextSplit = reportsClaudeCacheSplit(next);
  let input = largest('input_tokens');
  if (mergedSplit !== nextSplit) input = (nextSplit ? next.input_tokens : null) ?? merged.input_tokens;
  return {
    input_tokens: input,
    output_tokens: largest('output_tokens'),
    ...(mergedSplit || nextSplit ? {
      cache_read_input_tokens: largest('cache_read_input_tokens'),
      cache_creation_input_tokens: largest('cache_creation_input_tokens')
    } : {})
  };
}

function claudeTokens(usage) {
  return makeTokens({
    input: usage.input_tokens,
    output: usage.output_tokens, // Anthropic folds thinking into output_tokens; no separate reasoning field
    cacheRead: usage.cache_read_input_tokens,
    cacheWrite: usage.cache_creation_input_tokens,
    reasoning: 0
  });
}

function parseClaudeTranscript(text) {
  return parseClaudeTranscriptLines(String(text || '').split(/\r?\n/));
}

// Tokscale assigns a sidechain file to the session on its first parsed
// record. An independent session under the same directory stays independent.
function* claudeRecords(lines, parentId) {
  let first = true;
  for (const line of lines) {
    if (!line.trim()) continue;
    let record;
    try { record = JSON.parse(line); } catch (_) { continue; }
    if (!record || typeof record.type !== 'string') continue;
    if (first && parentId && (record.isSidechain !== true || record.sessionId !== parentId)) return;
    first = false;
    yield record;
  }
}

function claudeAgentFiles(filePath, transcriptFs) {
  const { dir, name } = path.parse(filePath);
  const folder = path.join(dir, name, 'subagents');
  let entries;
  try {
    entries = transcriptFs.readdirSync(folder, { withFileTypes: true, recursive: true });
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw error;
  }
  return entries.filter(entry => entry.isFile() && /^agent-.+\.jsonl(?:\.zst)?$/.test(entry.name))
    .map(entry => path.join(entry.parentPath, entry.name));
}

function claudeAgentToolId(file, transcriptFs) {
  // A running or nested agent can have a sidecar before its result arrives.
  try {
    const meta = file.replace(/\.jsonl(?:\.zst)?$/, '.meta.json');
    return JSON.parse(transcriptFs.readFileSync(meta, 'utf8')).toolUseId;
  } catch (_) { return null; }
}

function parseClaudeTranscriptLines(lines, filePath, sessionId, transcriptFs = fs) {
  const seenLineUuids = new Set();
  const replies = new Map();
  const calls = new Map();
  const agentTools = new Map();
  const groups = [];

  // Keep one owner per real prompt. A child is a stream of replies, never
  // another user prompt. Resolve its owner after reading all sibling files.
  function readStream(records, child) {
    let group = { turns: [] };
    if (!child) groups.push(group);
    for (const record of records) {
      if (record.uuid) {
        if (seenLineUuids.has(record.uuid)) continue;
        seenLineUuids.add(record.uuid);
      }
      const message = record.message || {};
      const timestamp = record.timestamp || '';
      const parts = Array.isArray(message.content) ? message.content : [];
      if (record.type === 'user') {
        const agentId = record.toolUseResult?.agentId;
        if (agentId) {
          const results = parts.filter(part => part?.type === 'tool_result');
          const tool = results.length === 1 && results[0].tool_use_id;
          // Resuming an agent can link the same file to multiple requests.
          // A single sidecar cannot apportion that history between them.
          if (tool) {
            const ambiguous = agentTools.has(agentId) && agentTools.get(agentId) !== tool;
            agentTools.set(agentId, ambiguous ? null : tool);
          }
        }
        if (child) continue;
        // A background completion can arrive after a later prompt.
        // Route its follow-up to the launch, without displaying the internal XML.
        if (record.origin?.kind === 'task-notification' && typeof message.content === 'string') {
          const tool = message.content.match(/<tool-use-id>([^<]+)<\/tool-use-id>/)?.[1];
          if (tool) {
            group = { turns: [], tool };
            groups.push(group);
            continue;
          }
        }
        const text = claudePromptText(message.content);
        if (text === null) continue;
        group = { prompt: { kind: 'prompt', timestamp, text }, turns: [] };
        groups.push(group);
        continue;
      }
      if (record.type !== 'assistant') continue;
      const tools = parts.filter(part => part?.type === 'tool_use');
      for (const tool of tools) {
        if (tool.id && !calls.has(tool.id) && (tool.name === 'Agent' || tool.name === 'Task')) {
          calls.set(tool.id, group);
          group.launchedAgent = true;
        }
      }
      if (!message.usage) continue;
      // One API reply can be split over several blocks or replayed across
      // transcripts. Match Tokscale's message/request pair across the session.
      const key = message.id && JSON.stringify([message.id, record.requestId]);
      const reply = key && replies.get(key);
      const names = tools.map(tool => tool.name);
      if (reply) {
        reply.usage = mergeClaudeUsage(reply.usage, message.usage);
        reply.event.tokens = claudeTokens(reply.usage);
        reply.event.tools = uniqueTools(reply.event.tools.concat(names));
        continue;
      }
      const event = { kind: 'turn', timestamp, tokens: claudeTokens(message.usage), tools: uniqueTools(names) };
      if (key) replies.set(key, { event, usage: message.usage });
      group.turns.push(event);
    }
    return group;
  }

  readStream(claudeRecords(lines), false);
  for (const file of filePath ? claudeAgentFiles(filePath, transcriptFs) : []) {
    try {
      const child = readStream(claudeRecords(readTranscriptLines(file, transcriptFs), sessionId), true);
      if (child.turns.length || child.launchedAgent) {
        child.file = file;
        groups.push(child);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  // Resolve all links before folding: a nested agent can sort before its
  // parent, and a completion can name a call found only in that parent.
  for (const group of groups) {
    if (group.file) {
      const agentId = path.basename(group.file).slice('agent-'.length).replace(/\.jsonl(?:\.zst)?$/, '');
      group.tool = agentTools.has(agentId) ? agentTools.get(agentId) : claudeAgentToolId(group.file, transcriptFs);
    }
  }
  return foldClaudeAgents(groups, calls);
}

function claudePromptOwner(group, calls) {
  if (!group.tool) return group;
  const visited = new Set();
  let owner = group;
  while (calls.has(owner.tool)) {
    if (visited.has(owner)) return group;
    visited.add(owner);
    owner = calls.get(owner.tool);
  }
  return owner;
}

function foldClaudeAgents(groups, calls) {
  const roots = [];
  for (const group of groups) {
    const owner = claudePromptOwner(group, calls);
    if (owner !== group) {
      for (const turn of group.turns) owner.turns.push(turn);
      owner.merged = true;
      continue;
    }
    if (group.file || group.tool) {
      // Without a reliable link, keep usage separate from unrelated prompts.
      group.prompt = { kind: 'prompt', timestamp: group.turns[0]?.timestamp || '', text: group.file ? '[Agent]' : '[Task]' };
    }
    roots.push(group);
  }

  const events = [];
  for (const group of roots) {
    if (group.prompt) events.push(group.prompt);
    if (group.merged) group.turns.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    for (const turn of group.turns) events.push(turn);
  }
  return events;
}

function codexToolName(payload) {
  return payload.name || payload.tool_name || payload.tool || '';
}

function parseCodexTranscriptData(lines) {
  const events = [];
  let canonicalSessionId = '';
  let sawSessionMeta = false;
  let pendingTools = [];
  let adjacentPrompt = null;
  let previousUsageCheckpoint = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // Codex can persist the same prompt in either schema order. Snapshot and clear the candidate
    // for every physical JSONL record so only adjacent, equivalent prompt records are coalesced.
    const previousPrompt = adjacentPrompt;
    adjacentPrompt = null;
    let obj;
    try { obj = JSON.parse(trimmed); } catch (_) { continue; }
    const payload = obj.payload || {};
    if (obj.type === 'session_meta' && !sawSessionMeta) {
      sawSessionMeta = true;
      const id = typeof payload.id === 'string' ? payload.id.trim() : '';
      if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) canonicalSessionId = id;
    }
    if (obj.type === 'response_item' && (payload.type === 'function_call' || payload.type === 'custom_tool_call' || payload.type === 'tool_search_call')) {
      const name = codexToolName(payload);
      if (name) pendingTools.push(name);
    } else if (obj.type === 'event_msg' && payload.type === 'mcp_tool_call_end') {
      const name = codexToolName(payload);
      if (name) pendingTools.push(name);
    } else if (obj.type === 'event_msg' && payload.type === 'user_message') {
      const text = codexPromptText(payload.message || payload.text || '');
      const imageCount = (Array.isArray(payload.images) ? payload.images.length : 0)
        + (Array.isArray(payload.local_images) ? payload.local_images.length : 0);
      const marker = imageCount > 1 ? `[${imageCount} images]` : (imageCount === 1 ? '[image]' : '');
      const label = [marker, text].filter(Boolean).join(' '); // image-bearing prompts keep an [image] marker like Claude
      // empty + no image → degenerate user_message; skip so its turns fold into the real prompt
      if (label) {
        const prompt = { kind: 'prompt', timestamp: obj.timestamp || '', text: label };
        // Keep event_msg as the canonical renderer text when it follows its response_item twin.
        if (previousPrompt?.source === 'response_item'
          && previousPrompt.index === events.length - 1
          && previousPrompt.text === label) {
          events[previousPrompt.index] = prompt;
        } else {
          events.push(prompt);
        }
        adjacentPrompt = { source: 'event_msg', index: events.length - 1, text: label };
      }
    } else if (obj.type === 'response_item') {
      const label = codexResponseItemPrompt(payload);
      if (label) {
        // External-session imports persist event_msg first. Its response_item twin is model
        // history, not a second user-visible boundary, so retain the canonical event_msg.
        if (previousPrompt?.source !== 'event_msg'
          || previousPrompt.index !== events.length - 1
          || previousPrompt.text !== label) {
          events.push({ kind: 'prompt', timestamp: obj.timestamp || '', text: label });
        }
        adjacentPrompt = { source: 'response_item', index: events.length - 1, text: label };
      }
    } else if (obj.type === 'event_msg' && payload.type === 'token_count') {
      const u = payload.info && payload.info.last_token_usage;
      if (!u) continue; // session-start / idle tick with no turn usage — not a reply
      // Codex follows OpenAI's convention: input_tokens INCLUDES cached_input_tokens and
      // output_tokens INCLUDES reasoning_output_tokens. Make the input disjoint from cache (so
      // in + out + cacheRead == total_tokens) and keep reasoning as an informational subset of
      // output. Adding cache or reasoning on top would double-count (the original bug).
      const cacheRead = num(u.cached_input_tokens);
      const tokens = makeTokens({
        input: Math.max(0, num(u.input_tokens) - cacheRead),
        output: u.output_tokens,
        cacheRead,
        cacheWrite: 0,
        reasoning: u.reasoning_output_tokens
      });
      if (tokens.total === 0) { pendingTools = []; continue; } // empty bookkeeping tick — skip
      // Repeated usage records share a timestamp, a cumulative checkpoint and turn usage.
      // Keep later records with the same counters, including in concatenated archives.
      const timestamp = obj.timestamp || '';
      const cumulative = payload.info.total_token_usage;
      const hasCheckpoint = typeof timestamp === 'string' && timestamp
        && Number.isSafeInteger(cumulative?.total_tokens) && cumulative.total_tokens > 0;
      const checkpoint = hasCheckpoint
        ? [timestamp, cumulative.total_tokens, num(cumulative.input_tokens), num(cumulative.cached_input_tokens),
          num(cumulative.output_tokens), num(cumulative.reasoning_output_tokens),
          tokens.input, tokens.cacheRead, tokens.output, tokens.reasoning].join(':')
        : null;
      if (checkpoint !== null && checkpoint === previousUsageCheckpoint) continue;
      previousUsageCheckpoint = checkpoint;
      events.push({ kind: 'turn', timestamp, tokens, tools: uniqueTools(pendingTools) });
      pendingTools = [];
    }
  }
  return { events, canonicalSessionId };
}

function parseCodexTranscript(text) {
  return parseCodexTranscriptData(String(text || '').split(/\r?\n/)).events;
}

// CodeBuddy timestamps are epoch milliseconds; every other transcript here
// stamps ISO strings, and the shared grouping compares timestamps as text, so
// they are normalized on the way in.
function codebuddyTimestamp(value) {
  const ms = Number(value);
  const date = new Date(Number.isFinite(ms) && ms > 0 ? ms : (typeof value === 'string' ? value : NaN));
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

// CodeBuddy persists one model response per `providerData.messageId`, as either
// a `function_call` (the response asked for a tool) or an assistant message
// (it answered in text), and puts the response's token usage on whichever of
// the two records it wrote — overwhelmingly the call, so reading only assistant
// messages would find usage for a fifth of the turns. Emitting one turn per
// messageId also keeps the response count aligned with the message count
// tokscale reports for this client, and folding the same records reproduces the
// session's input, output and cache-read totals exactly.
function parseCodebuddyTranscript(text) {
  return parseCodebuddyTranscriptLines(String(text || '').split(/\r?\n/));
}

function parseCodebuddyTranscriptLines(lines) {
  const events = [];
  // The turn object is pushed on first sight and filled in place: a response's
  // records are adjacent, and its usage may arrive on the call while its text
  // arrives on the message (or the other way round).
  const turns = new Map();
  // Tool calls a response cannot claim — older WorkBuddy builds wrote no
  // grouping id at all, so a call before a usage-bearing reply cannot be
  // attached to one. They ride the next emitted turn, the way the Codex
  // parser consumes its pending calls.
  const pendingTools = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry;
    try { entry = JSON.parse(trimmed); } catch (_) { continue; }

    if (isUserPromptRecord(entry)) {
      // Ungrouped calls cannot belong to a response after a new prompt.
      pendingTools.length = 0;
      const prompt = userPromptText(entry);
      events.push({ kind: 'prompt', timestamp: codebuddyTimestamp(entry.timestamp), text: prompt });
      continue;
    }
    const isResponse = entry.type === 'function_call'
      || (entry.type === 'message' && entry.role === 'assistant');
    if (!isResponse) continue;
    const messageId = messageIdOf(entry);
    const usage = usageTokens(entry);

    if (!messageId) {
      // Older builds recorded usage without the grouping id, so the record is
      // its own response. One with usage becomes a turn on its own; a call
      // without usage joins the next turn's tools, since nothing ties it to a
      // response of its own.
      if (usage) {
        const tools = [...pendingTools];
        pendingTools.length = 0;
        if (entry.type === 'function_call') tools.push(entry.name || entry.tool_name || '');
        events.push({
          kind: 'turn',
          timestamp: codebuddyTimestamp(entry.timestamp),
          tokens: usage,
          tokensAvailable: true,
          tools
        });
      } else if (entry.type === 'function_call') {
        const name = entry.name || entry.tool_name;
        if (typeof name === 'string' && name) pendingTools.push(name);
      }
      continue;
    }

    let turn = turns.get(messageId);
    if (!turn) {
      turn = { kind: 'turn', timestamp: '', tokens: emptyTokens(), tokensAvailable: false, tools: [] };
      turns.set(messageId, turn);
      events.push(turn);
    }
    if (!turn.timestamp) turn.timestamp = codebuddyTimestamp(entry.timestamp);
    if (entry.type === 'function_call') {
      const name = entry.name || entry.tool_name;
      if (typeof name === 'string' && name) turn.tools.push(name);
    }
    // A response whose usage never arrived keeps `tokensAvailable: false`, which
    // the shared grouping and the detail view both understand: the reply is
    // still shown, with its tools, and only its token numbers are missing.
    // Tokscale keeps the largest usage for a repeated response, replacing it
    // on a tie. Its period follows that usage record, not an earlier companion.
    if (usage && (!turn.tokensAvailable || usage.total >= turn.tokens.total)) {
      turn.tokens = usage;
      turn.tokensAvailable = true;
      turn.timestamp = codebuddyTimestamp(entry.timestamp) || turn.timestamp;
    }
  }
  return events;
}

// Pi (pi.dev) and OMP write the same conversation format, with billed
// operations as separate entries. OMP's title slot is naturally ignored
// because only user messages create prompt boundaries; summary, tool and
// standalone usage contributes to totals without counting as assistant replies.
// Both follow OpenAI's convention: totalTokens is input + output + cacheRead +
// cacheWrite, and reasoning is an informational subset of output.
function piPromptText(content) {
  if (typeof content === 'string') return cleanPromptText(content) || null;
  if (!Array.isArray(content)) return null;
  const text = content
    .filter((part) => part && part.type === 'text')
    .map((part) => String(part.text || ''))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (text) return text;
  const images = content.filter((part) => part && part.type === 'image').length;
  if (!images) return null;
  return images > 1 ? `[${images} images]` : '[image]';
}

function parsePiTranscriptLines(lines) {
  const events = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try { obj = JSON.parse(trimmed); } catch (_) { continue; }
    const message = obj.type === 'message' ? obj.message || {} : {};
    const timestamp = obj.timestamp || '';
    if (message.role === 'user') {
      const text = piPromptText(message.content);
      if (text) events.push({ kind: 'prompt', timestamp, text });
      continue;
    }
    let type;
    let u;
    if (message.role === 'assistant' || message.role === 'toolResult') {
      u = message.usage;
      if (message.role === 'toolResult') type = 'tool-usage';
    } else if (obj.type === 'compaction' || obj.type === 'branch_summary' || obj.type === 'usage') {
      u = obj.usage;
      type = obj.type === 'compaction' ? 'compaction-summary'
        : obj.type === 'branch_summary' ? 'branch-summary'
          : obj.kind === 'cache_warm' ? 'cache-warm' : 'usage';
    }
    if (u) {
      const tools = message.role === 'assistant' && Array.isArray(message.content)
        ? message.content.filter((part) => part && part.type === 'toolCall').map((part) => part.name)
        : [];
      events.push({
        kind: 'turn',
        ...(type ? { type } : {}),
        timestamp,
        tokens: makeTokens({
          input: u.input,
          output: u.output,
          cacheRead: u.cacheRead,
          cacheWrite: u.cacheWrite,
          reasoning: u.reasoning ?? u.reasoningTokens
        }),
        // Pi and OMP report each operation's cost; prefer it over the
        // proportional split of the session subtotal.
        cost: num(u.cost && u.cost.total),
        tools: uniqueTools(tools)
      });
    }
  }
  return events;
}

function parsePiTranscript(text) {
  return parsePiTranscriptLines(String(text || '').split(/\r?\n/));
}

function emptyTokens() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 };
}

function addTokens(target, src) {
  target.input += src.input; target.output += src.output;
  target.cacheRead += src.cacheRead; target.cacheWrite += src.cacheWrite;
  target.reasoning += src.reasoning; target.total += src.total;
  return target;
}

function newExchange(promptPreview, timestamp) {
  return {
    promptPreview,
    startedAt: timestamp || '',
    endedAt: timestamp || '',
    turnCount: 0,
    tools: [],
    tokens: emptyTokens(),
    tokensAvailable: true,
    costEstimate: 0,
    turns: []
  };
}

function finalizeExchange(ex) {
  // Paid non-reply usage such as a DSH compaction summary or failed/retried
  // assistant attempt stays in `turns` for period filtering, token totals and
  // cost allocation, but must not inflate the user-facing conversation count.
  ex.turnCount = ex.turns.filter((turn) => ![
    'compaction-summary', 'assistant-attempt', 'branch-summary', 'tool-usage', 'cache-warm', 'usage'
  ].includes(turn.type)).length;
  ex.tools = uniqueTools(ex.turns.flatMap((t) => t.tools));
  ex.tokensAvailable = ex.turns.every((turn) => turn.tokensAvailable !== false);
  const unpriced = ex.turns.reduce((sum, turn) => sum + num(turn.unpricedTokens), 0);
  if (unpriced > 0) ex.unpricedTokens = unpriced;
  return ex;
}

function groupEvents(events) {
  const exchanges = [];
  let current = null;
  for (const event of events) {
    if (event.kind === 'prompt') {
      if (current) finalizeExchange(current);
      current = newExchange(event.text || '', event.timestamp);
      exchanges.push(current);
    } else if (event.kind === 'turn') {
      if (!current) { current = newExchange('', event.timestamp); exchanges.push(current); }
      // event.cost is set for OpenCode (real per-message cost); claude/codex leave it undefined → 0.
      const turnEntry = {
        ...(event.type ? { type: event.type } : {}),
        timestamp: event.timestamp,
        ...(event.replyText ? { replyText: event.replyText } : {}),
        tokens: event.tokens,
        tokensAvailable: event.tokensAvailable !== false,
        tools: event.tools,
        costEstimate: num(event.cost),
        ...(event.model ? { model: event.model } : {}),
        ...(event.unpricedTokens > 0 ? { unpricedTokens: num(event.unpricedTokens) } : {})
      };
      current.turns.push(turnEntry);
      addTokens(current.tokens, event.tokens);
      if (event.timestamp && (!current.startedAt || event.timestamp < current.startedAt)) current.startedAt = event.timestamp;
      if (event.timestamp && event.timestamp > current.endedAt) current.endedAt = event.timestamp;
    }
  }
  if (current) finalizeExchange(current);
  return exchanges;
}

// `range:<YYYY-MM-DD>:<YYYY-MM-DD>` selects local days inclusively, for the
// native Yesterday / Week / Last 7 days / Last 30 days a session row was opened from.
const DAY_RANGE_PERIOD = /^range:(\d{4}-\d{2}-\d{2}):(\d{4}-\d{2}-\d{2})$/;

function withinPeriod(timestamp, period, now) {
  if (period === 'total') return true;
  const date = new Date(timestamp || '');
  if (Number.isNaN(date.getTime())) return false;
  const range = DAY_RANGE_PERIOD.exec(String(period));
  if (range) {
    const day = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    return day >= range[1] && day <= range[2];
  }
  if (period === 'today') {
    return date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  }
  if (period === 'month') {
    return date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth();
  }
  return true;
}

function filterExchangesByPeriod(exchanges, period, now = new Date()) {
  const result = [];
  for (const ex of exchanges) {
    const turns = ex.turns.filter((t) => withinPeriod(t.timestamp, period, now));
    if (turns.length === 0) continue;
    const next = newExchange(ex.promptPreview, ex.startedAt);
    next.turns = turns;
    next.tokensAvailable = turns.every((turn) => turn.tokensAvailable !== false);
    for (const t of turns) addTokens(next.tokens, t.tokens);
    next.startedAt = turns.reduce((min, t) => (t.timestamp && (!min || t.timestamp < min) ? t.timestamp : min), '');
    next.endedAt = turns.reduce((max, t) => (t.timestamp > max ? t.timestamp : max), '');
    result.push(finalizeExchange(next));
  }
  return result;
}

function distributeCost(exchanges, sessionCost) {
  const cost = num(sessionCost);
  const grandTotal = exchanges.reduce((acc, ex) => acc + ex.tokens.total, 0);
  for (const ex of exchanges) {
    ex.costEstimate = grandTotal > 0 ? cost * (ex.tokens.total / grandTotal) : 0;
    for (const t of ex.turns) {
      t.costEstimate = grandTotal > 0 ? cost * (t.tokens.total / grandTotal) : 0;
    }
  }
  return exchanges;
}

function totalsOf(exchanges, sessionCost) {
  const totalTokens = exchanges.reduce((acc, ex) => acc + ex.tokens.total, 0);
  const turnCount = exchanges.reduce((acc, ex) => acc + ex.turnCount, 0);
  return { totalTokens, costUsd: num(sessionCost), exchangeCount: exchanges.length, turnCount };
}

// OpenCode reports a real cost per assistant message, so exchanges use the true per-turn
// cost (summed) rather than the proportional split Claude/Codex need.
function sumRealCost(exchanges) {
  for (const ex of exchanges) {
    let cost = 0;
    for (const t of ex.turns) cost += num(t.costEstimate);
    ex.costEstimate = cost;
  }
  return exchanges;
}

function readOpenCodeSessionDetail({ sessionId, period = 'total', deps = {} }) {
  const { found, events, sessionCost } = opencodeSession.readSessionEvents(sessionId, deps);
  if (!found) return { found: false, client: 'opencode', sessionId, period, exchanges: [], totals: totalsOf([], sessionCost) };
  const now = new Date((deps.now || Date.now)());
  const grouped = sumRealCost(filterExchangesByPeriod(groupEvents(events), period, now));
  const filteredCost = grouped.reduce((acc, ex) => acc + num(ex.costEstimate), 0);
  return { found: true, client: 'opencode', sessionId, period, exchanges: grouped, totals: totalsOf(grouped, filteredCost) };
}

function readReasonixSessionDetail({ sessionId, reasonixSessionRef, period = 'total', home, deps = {} }) {
  const result = readReasonixSessionEvents({
    sessionId,
    sessionRef: reasonixSessionRef,
    home,
    env: deps.env || process.env,
    platform: deps.platform || process.platform,
    cwdDir: deps.cwdDir || process.cwd(),
    fsModule: deps.fsModule,
    pathModule: deps.pathModule
  });
  if (!result.found) return { found: false, client: 'reasonix', sessionId, period, exchanges: [], totals: totalsOf([], 0) };

  const now = new Date(deps.now || Date.now());
  const grouped = filterExchangesByPeriod(groupEvents(result.events), period, now);
  // Reasonix's reported session cost belongs to the native-session sidecar.
  // It is intentionally not promoted to the generic Session Detail cost.
  const tokenDataAvailable = grouped.every((exchange) => exchange.tokensAvailable !== false);
  return {
    found: true,
    client: 'reasonix',
    sessionId,
    period,
    exchanges: grouped,
    totals: totalsOf(grouped, 0),
    tokensAvailable: tokenDataAvailable,
    tokenDataUnavailable: !tokenDataAvailable
  };
}

// CodeBuddy conversations from the VS Code extension live in the extension's
// own store, not in a transcript file, so the generic file path below answers
// nothing for them. One reported trace id is one request: its user messages
// are the exchange's prompts and the request's own usage is its single turn —
// the client counts the same way (one usage-bearing request, one message).
function readCodebuddyExtensionSessionDetail({ sessionId, period, sessionCost, home, env, deps = {} }) {
  const session = codebuddyExtension.findExtensionSession(sessionId, {
    homeDir: home,
    env,
    platform: deps.platform,
    fs: deps.fs,
    dataRoots: deps.codebuddyExtensionDataRoots
  });
  if (!session) {
    return { found: false, client: 'codebuddy', sessionId, period, exchanges: [], totals: totalsOf([], sessionCost) };
  }

  const events = [];
  for (const entry of session.entries) {
    if (entry.role !== 'user') continue;
    // The client keeps the prompt the user actually saw beside the
    // context-wrapped payload; the fallback is that payload's own text.
    const prompt = cleanPromptText(entry.displayText || entry.text);
    if (!prompt) continue;
    events.push({ kind: 'prompt', timestamp: codebuddyTimestamp(entry.createdAt), text: prompt });
  }
  const tokens = buddyUsageTokens(session.usage);
  const timestamp = codebuddyTimestamp(session.startedAt)
    || session.entries.reduce((latest, entry) => {
      const candidate = codebuddyTimestamp(entry.createdAt);
      return candidate > latest ? candidate : latest;
    }, '');
  events.push({
    kind: 'turn',
    timestamp,
    model: session.model,
    tokens: tokens || emptyTokens(),
    tokensAvailable: Boolean(tokens),
    tools: []
  });

  const now = new Date((deps.now || Date.now)());
  const grouped = filterExchangesByPeriod(groupEvents(events), period, now);
  distributeCost(grouped, sessionCost);
  return { found: true, client: 'codebuddy', sessionId, period, exchanges: grouped, totals: totalsOf(grouped, sessionCost) };
}

function readSessionDetail({ client, sessionId, reasonixSessionRef, period = 'total', sessionCost = 0, home, env, useEnvRoots, customScanPaths, deps = {} }) {
  if (client === 'opencode') return readOpenCodeSessionDetail({ sessionId, period, deps });
  if (client === 'reasonix') return readReasonixSessionDetail({ sessionId, reasonixSessionRef, period, home, deps });
  if (client === 'antigravity') {
    const { found, events, error } = readAntigravitySessionEvents({ sessionId, home, env, useEnvRoots, customScanPaths });
    const now = new Date((deps.now || Date.now)());
    const exchanges = filterExchangesByPeriod(groupEvents(events), period === 'allTime' ? 'total' : period, now);
    // Match the existing estimate for providers that report tokens but no actual cost.
    distributeCost(exchanges, sessionCost);
    return {
      found, client, sessionId, period, exchanges,
      totals: totalsOf(exchanges, exchanges.some(exchange => exchange.tokens.total > 0) ? sessionCost : 0),
      tokenDataUnavailable: exchanges.length > 0 && exchanges.every(exchange => exchange.tokens.total === 0),
      ...(error ? { error } : {})
    };
  }
  const filePath = resolveSessionFile(client, sessionId, home, { env, useEnvRoots, customScanPaths, fs: deps.fs });
  if (!filePath && client === 'codebuddy') {
    return readCodebuddyExtensionSessionDetail({ sessionId, period, sessionCost, home, env, deps });
  }
  if (!filePath && client === 'codex') {
    const store = createLocalUsageStore({ homeDir: home, env, ...(deps.codexLocalUsageOptions || {}) });
    try {
      const rows = store.rows().filter((row) => row.threadId === sessionId && !row.nativeBacked);
      if (rows.length) {
        const events = rows.map((row) => ({
          kind: 'turn', type: 'assistant-attempt', timestamp: row.observedAt,
          tokens: makeTokens(row.usage), tools: [], model: row.model, unpricedTokens: row.usage.total
        }));
        const grouped = filterExchangesByPeriod(groupEvents(events), period, new Date((deps.now || Date.now)()));
        // A session subtotal cannot price unknown requests. The parent process
        // may resolve catalog rates for these per-request models after the
        // worker returns; until then every ledger request is explicitly unpriced.
        const unpricedTokens = grouped.reduce((sum, ex) => sum + num(ex.unpricedTokens), 0);
        return { found: true, client, sessionId, canonicalSessionId: sessionId, period,
          usageSource: 'codex-dots-local', usageCoverage: 'observed-only',
          exchanges: grouped, totals: { ...totalsOf(grouped, 0), unpricedTokens } };
      }
    } catch (_) { /* A damaged supplemental ledger must not break native details. */ }
    finally { store.close(); }
  }
  if (!filePath) return { found: false, client, sessionId, period, exchanges: [], totals: totalsOf([], sessionCost) };
  let parsed;
  let events;
  try {
    const lines = readTranscriptLines(filePath, deps.fs || fs);
    // The filename is a lookup key, not necessarily Codex's conversation identity.
    parsed = client === 'codex' ? parseCodexTranscriptData(lines) : null;
    // WorkBuddy writes the same transcript family as CodeBuddy Code.
    events = parsed ? parsed.events
      : (client === 'codebuddy' || client === 'workbuddy')
        ? parseCodebuddyTranscriptLines(lines)
      : PI_FORMAT_CLIENTS.has(client)
        ? parsePiTranscriptLines(lines)
        : parseClaudeTranscriptLines(lines, client === 'claude' ? filePath : null, sessionId, deps.fs);
  } catch (error) {
    if (error.code === 'ENOENT') return { found: false, client, sessionId, period, exchanges: [], totals: totalsOf([], sessionCost) };
    return {
      found: false, client, sessionId, period, exchanges: [], totals: totalsOf([], sessionCost),
      error: error.code === 'SESSION_DETAIL_LINE_TOO_LARGE' ? 'line-too-large' : 'read-failed'
    };
  }
  const now = new Date((deps.now || Date.now)());
  const grouped = filterExchangesByPeriod(groupEvents(events), period, now);
  // Pi and OMP price replies with `usage.cost.total`, so use the reported
  // per-turn costs instead of splitting the session subtotal. A provider that
  // reports no price (all zeros) falls back to that split.
  const reportedCost = PI_FORMAT_CLIENTS.has(client)
    ? grouped.reduce((sum, ex) => sum + ex.turns.reduce((turnSum, t) => turnSum + num(t.costEstimate), 0), 0)
    : 0;
  let costUsd = num(sessionCost);
  if (reportedCost > 0) {
    sumRealCost(grouped);
    costUsd = reportedCost;
  } else {
    distributeCost(grouped, sessionCost);
  }
  return {
    found: true, client, sessionId, period, exchanges: grouped, totals: totalsOf(grouped, costUsd),
    ...(parsed ? { canonicalSessionId: parsed.canonicalSessionId } : {})
  };
}

module.exports = {
  parseClaudeTranscript,
  parseCodebuddyTranscript,
  parseCodexTranscript,
  parsePiTranscript,
  makeTokens,
  readCodebuddyExtensionSessionDetail,
  groupEvents,
  filterExchangesByPeriod,
  distributeCost,
  readSessionDetail
};
