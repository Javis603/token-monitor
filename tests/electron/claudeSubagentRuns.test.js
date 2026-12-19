// @ts-check
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createClaudeSubagentRuns } = require('../../src/electron/providers/claude/subagentRuns');

/** @param {string} id @param {string} timestamp @param {object} usage */
function line(id, timestamp, usage) {
  return JSON.stringify({ timestamp, message: { id, model: 'claude-opus-5-5', usage } });
}

test('Claude subagent summary groups runs by agent type inside the range', async (t) => {
  const config = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-claude-subagents-'));
  t.after(() => fs.rmSync(config, { recursive: true, force: true }));
  const dir = path.join(config, 'projects', 'proj', 'session-1', 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  const usage = { input_tokens: 10, cache_read_input_tokens: 20, cache_creation_input_tokens: 30, output_tokens: 40 };
  // One message repeated across lines counts once; the second message is out of range.
  fs.writeFileSync(path.join(dir, 'agent-a.jsonl'), [
    line('m1', '2026-12-18T10:00:00Z', usage),
    line('m1', '2026-12-18T10:00:01Z', usage),
    line('m2', '2026-12-10T10:00:00Z', usage)
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'agent-a.meta.json'), JSON.stringify({ agentType: 'Explore', finished: true }));
  fs.writeFileSync(path.join(dir, 'agent-b.jsonl'), line('m3', '2026-12-18T11:00:00Z', { output_tokens: 5 }));
  fs.writeFileSync(path.join(dir, 'agent-b.meta.json'), JSON.stringify({ agentType: 'Plan', finished: false }));
  // Finished with nothing in range: left out.
  fs.writeFileSync(path.join(dir, 'agent-c.jsonl'), line('m4', '2026-12-01T10:00:00Z', usage));

  const runs = createClaudeSubagentRuns({ env: { CLAUDE_CONFIG_DIR: config } });
  const since = Date.parse('2026-12-18T00:00:00Z');
  const summary = await runs.summary({ since }, fs.statSync(path.join(dir, 'agent-b.jsonl')).mtimeMs + 1000);
  assert.deepEqual(summary, {
    runs: 2,
    running: 1,
    types: [
      { agentType: 'Explore', runs: 1, tokens: 100, running: 0 },
      { agentType: 'Plan', runs: 1, tokens: 5, running: 1 }
    ]
  });

  // A still-open run reads as finished once it has been quiet for two minutes.
  const later = await runs.summary({ since: Date.parse('2026-12-19T00:00:00Z') }, Date.now() + 10 * 60 * 1000);
  assert.deepEqual(later, { runs: 0, running: 0, types: [] });
});
