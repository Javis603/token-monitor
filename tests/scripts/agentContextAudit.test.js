'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { isDocument, isInstruction, units } = require('../../scripts/agent-context/inventory');
const { scorecard } = require('../../scripts/agent-context/scorecard');

// Synthetic fixtures test the scoring algorithm. They are not model results.
function fixture() {
  const runs = [];
  for (const task of ['umbrella-client-scans', 'worker-public-stats']) for (const condition of ['A', 'B', 'C']) for (const replicate of [1, 2, 3]) {
    const id = `${task}/${condition}/${replicate}`;
    runs.push({ task, condition, replicate, status: 'valid', blinded: true, leakAuditPassed: true,
      probes: [true, true, true, true, true, false, false, false], judgeScore: 0, hardGatesPassed: true,
      sessionId: `solver-${id}`, judgeSessionId: `judge-${id}`, solverModel: 'fixture-solver-v1', judgeModel: 'fixture-judge-v1',
      codeTreeHash: '1'.repeat(64), textManifestHash: condition.toLowerCase().repeat(64), transcriptHash: '2'.repeat(64),
      artifactHash: '3'.repeat(64), blindedInputHash: '4'.repeat(64), probeResultHash: '5'.repeat(64), leakAuditHash: '6'.repeat(64) });
  }
  return runs;
}

test('inventory recognizes instructions without treating provider claude.md as CLAUDE.md', () => {
  for (const file of ['AGENTS.md', 'nested/AGENTS.md', '.cursorrules', '.cursor/rules/a.mdc', '.agents/skills/a/SKILL.md', '.claude/skills/a/helper.txt', '.github/instructions/a.instructions.md']) {
    assert.equal(isInstruction(file), true, file); assert.equal(isDocument(file), true, file);
  }
  assert.equal(isInstruction('docs/providers/claude.md'), false);
  assert.equal(isDocument('docs/API.md'), true);
  assert.equal(isDocument('src/shared/collector.js'), false);
});

test('retrieval units retain lines without inventing semantic classifications', () => {
  const result = units('# Heading\n\nFirst claim. Second claim.\nContinuation.\n');
  assert.deepEqual(result.map(unit => [unit.startLine, unit.endLine]), [[1, 1], [3, 4]]);
  assert.ok(result.every(unit => unit.classification === null && unit.review === 'unreviewed'));
});

test('missing runs, malformed records and missing evidence block pruning', () => {
  for (const runs of [[], fixture().slice(1), [...fixture(), fixture()[0]]]) assert.equal(scorecard(runs).status, 'no-decision');
  for (const invalid of [null, undefined, 1, [], 'run']) {
    const runs = fixture(); runs[0] = invalid; assert.equal(scorecard(runs).status, 'no-decision');
  }
  const runs = fixture(); delete runs[0].artifactHash; assert.equal(scorecard(runs).status, 'no-decision');
});

test('ties and a one-point gain choose the smaller set', () => {
  const runs = fixture(); assert.equal(scorecard(runs).retainedCondition, 'C');
  for (const run of runs) if (run.condition !== 'C') run.judgeScore = 1;
  assert.equal(scorecard(runs).retainedCondition, 'C');
});

test('two points on each task promote the smallest sufficient set', () => {
  const runs = fixture(); for (const run of runs) if (run.condition !== 'C') run.judgeScore = 2;
  assert.equal(scorecard(runs).retainedCondition, 'B');
  for (const run of runs) if (run.condition === 'A') run.judgeScore = 4;
  assert.equal(scorecard(runs).retainedCondition, 'A');
});

test('one task cannot compensate for no improvement on the other', () => {
  const runs = fixture(); for (const run of runs) if (run.task === 'umbrella-client-scans' && run.condition !== 'C') run.judgeScore = 4;
  assert.equal(scorecard(runs).retainedCondition, 'C');
});

test('judge points cannot hide the loss of an objective probe', () => {
  const runs = fixture(); for (const run of runs) if (run.condition !== 'C') { run.probes[0] = false; run.judgeScore = 4; }
  assert.equal(scorecard(runs).retainedCondition, 'C');
});

test('leaks, unblinding, reused sessions, changed models or trees fail closed', () => {
  for (const change of [
    runs => { runs[0].leakAuditPassed = false; }, runs => { runs[0].blinded = false; },
    runs => { runs[0].sessionId = runs[1].sessionId; }, runs => { runs[0].judgeSessionId = runs[1].sessionId; },
    runs => { runs[0].codeTreeHash = 'f'.repeat(64); }, runs => { runs[0].textManifestHash = 'f'.repeat(64); },
    runs => { runs[0].solverModel = 'other'; }, runs => { runs[0].judgeModel = runs[0].solverModel; },
    runs => { runs[0] = { ...runs[1] }; },
  ]) { const runs = fixture(); change(runs); assert.equal(scorecard(runs).status, 'no-decision'); }
});

test('an unsafe smaller set is not retained when alternatives miss the threshold', () => {
  const runs = fixture(); for (const run of runs) run.hardGatesPassed = false;
  assert.equal(scorecard(runs).status, 'no-decision');
});
