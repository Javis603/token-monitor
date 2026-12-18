// @ts-check
'use strict';

// Lists Claude Code subagent runs one by one for the Home "Subagents" module.
// Usage already folds these transcripts into their parent session; this reads
// <config>/projects/<project>/<session>/subagents/agent-*.jsonl (+ .meta.json)
// only to say which agent types spent the tokens.
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { resolveClaudeConfigDir } = require('../../../shared/providers/claude/paths');

const RUNNING_MS = 2 * 60 * 1000;

/** @param {string} dir */
async function listDir(dir) {
  try { return await fs.readdir(dir, { withFileTypes: true }); } catch { return []; }
}

/** @param {string} file */
async function readJson(file) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return null; }
}

/** @param {string} file @param {import('node:fs').Stats} stat */
async function parseRun(file, stat) {
  const meta = (await readJson(file.replace(/\.jsonl$/, '.meta.json'))) || {};
  const text = await fs.readFile(file, 'utf8');
  // One assistant message spans several lines that repeat the same usage.
  const byMessage = new Map();
  for (const line of text.split('\n')) {
    if (!line) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    const usage = entry?.message?.usage;
    if (!usage) continue;
    const ts = Date.parse(entry.timestamp) || 0;
    byMessage.set(entry.message.id || `${ts}:${byMessage.size}`, {
      ts,
      tokens: (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0)
        + (usage.cache_creation_input_tokens || 0) + (usage.output_tokens || 0)
    });
  }
  return {
    agentType: typeof meta.agentType === 'string' && meta.agentType ? meta.agentType : 'general-purpose',
    finished: meta.finished !== false,
    lastAt: stat.mtimeMs,
    messages: [...byMessage.values()]
  };
}

/** @param {{ env?: NodeJS.ProcessEnv, homeDir?: string }} [options] */
function createClaudeSubagentRuns({ env = process.env, homeDir = os.homedir() } = {}) {
  /** @type {Map<string, { key: string, run: Awaited<ReturnType<typeof parseRun>> }>} */
  const cache = new Map();

  async function scan() {
    const projectsDir = path.join(resolveClaudeConfigDir({ env, homeDir }), 'projects');
    const runs = [];
    const seen = new Set();
    for (const project of await listDir(projectsDir)) {
      if (!project.isDirectory()) continue;
      for (const session of await listDir(path.join(projectsDir, project.name))) {
        if (!session.isDirectory()) continue;
        const dir = path.join(projectsDir, project.name, session.name, 'subagents');
        for (const entry of await listDir(dir)) {
          if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
          const file = path.join(dir, entry.name);
          seen.add(file);
          let stat;
          try { stat = await fs.stat(file); } catch { continue; }
          const key = `${stat.mtimeMs}:${stat.size}`;
          let hit = cache.get(file);
          if (!hit || hit.key !== key) {
            try { hit = { key, run: await parseRun(file, stat) }; } catch { continue; }
            cache.set(file, hit);
          }
          runs.push(hit.run);
        }
      }
    }
    for (const file of cache.keys()) if (!seen.has(file)) cache.delete(file);
    return runs;
  }

  /**
   * Tokens per agent type inside [since, until). A run with no tokens in range
   * is left out unless it is still running.
   * @param {{ since?: unknown, until?: unknown }} [range]
   */
  async function summary(range = {}, now = Date.now()) {
    const since = Number(range.since) || 0;
    const until = Number(range.until) || Infinity;
    const types = new Map();
    let runCount = 0, running = 0;
    for (const run of await scan()) {
      let tokens = 0;
      for (const m of run.messages) if (m.ts >= since && m.ts < until) tokens += m.tokens;
      const live = !run.finished && now - run.lastAt < RUNNING_MS;
      if (!tokens && !live) continue;
      runCount++;
      if (live) running++;
      const type = types.get(run.agentType) || { agentType: run.agentType, runs: 0, tokens: 0, running: 0 };
      type.runs++;
      type.tokens += tokens;
      if (live) type.running++;
      types.set(run.agentType, type);
    }
    return {
      runs: runCount,
      running,
      types: [...types.values()].sort((a, b) => b.tokens - a.tokens || a.agentType.localeCompare(b.agentType))
    };
  }

  return { summary };
}

module.exports = { createClaudeSubagentRuns };
