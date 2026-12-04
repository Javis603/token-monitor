'use strict';

const fs = require('node:fs');
const protocol = require('./preregistered.json');
const conditions = protocol.pruneRule.order;
const tasks = protocol.tasks.map(task => task.id);
const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

// Validate an auditor's evidence index. This is not an agent runner and cannot
// establish the authenticity or existence of the indexed transcripts/artifacts.
function scorecard(runs) {
  const blocked = reason => ({ status: 'no-decision', reason, retainedCondition: null });
  if (!Array.isArray(runs) || runs.length !== tasks.length * conditions.length * 3) return blocked('All 18 audited runs are required; absence is not a zero score.');
  const keys = new Set(), sessions = new Set(), code = new Map(), text = new Map();
  const solvers = new Set(), judges = new Set();
  for (const run of runs) {
    if (!run || typeof run !== 'object' || Array.isArray(run)) return blocked('Every run must be an evidence record.');
    const key = `${run.task}/${run.condition}/${run.replicate}`;
    if (!tasks.includes(run.task) || !conditions.includes(run.condition) || ![1, 2, 3].includes(run.replicate) || keys.has(key)) return blocked('Unexpected or duplicate task, condition or replicate.');
    keys.add(key);
    if (run.status !== 'valid' || run.blinded !== true || run.leakAuditPassed !== true) return blocked('Invalid, unblinded or unaudited run.');
    if (!Array.isArray(run.probes) || run.probes.length !== 8 || run.probes.some(value => typeof value !== 'boolean')) return blocked('Eight objective probe groups are required.');
    if (!Number.isInteger(run.judgeScore) || run.judgeScore < 0 || run.judgeScore > 4 || typeof run.hardGatesPassed !== 'boolean') return blocked('Invalid score or hard-gate status.');
    for (const field of ['sessionId', 'judgeSessionId']) {
      if (typeof run[field] !== 'string' || !run[field] || sessions.has(run[field])) return blocked('All solver and judge sessions must be fresh.');
      sessions.add(run[field]);
    }
    if (!run.solverModel || !run.judgeModel || typeof run.solverModel !== 'string' || typeof run.judgeModel !== 'string' || run.solverModel === run.judgeModel) return blocked('Frozen, separate solver and judge models are required.');
    solvers.add(run.solverModel); judges.add(run.judgeModel);
    for (const field of ['codeTreeHash', 'textManifestHash', 'transcriptHash', 'artifactHash', 'blindedInputHash', 'probeResultHash', 'leakAuditHash']) {
      if (typeof run[field] !== 'string' || !/^[a-f0-9]{64}$/.test(run[field])) return blocked(`Missing evidence hash: ${field}.`);
    }
    if (code.has(run.task) && code.get(run.task) !== run.codeTreeHash) return blocked('Non-text starting trees differ within a task.');
    if (text.has(run.condition) && text.get(run.condition) !== run.textManifestHash) return blocked('Text changed between replicates.');
    code.set(run.task, run.codeTreeHash); text.set(run.condition, run.textManifestHash);
  }
  if (solvers.size !== 1 || judges.size !== 1) return blocked('Model revisions changed between runs.');
  const group = (task, condition) => runs.filter(run => run.task === task && run.condition === condition);
  const score = run => run.probes.filter(Boolean).length * 2 + run.judgeScore;
  const medians = Object.fromEntries(conditions.map(condition => [condition, Object.fromEntries(tasks.map(task => [task, median(group(task, condition).map(score))]))]));
  let winner = conditions[0];
  for (const larger of conditions.slice(1)) {
    if (runs.filter(run => run.condition === larger).every(run => run.hardGatesPassed) && tasks.every(task => {
      const smallerRuns = group(task, winner), largerRuns = group(task, larger);
      const noProbeLoss = Array.from({ length: 8 }, (_, index) => index).every(index =>
        !smallerRuns.every(run => run.probes[index]) || largerRuns.every(run => run.probes[index]));
      return medians[larger][task] - medians[winner][task] >= protocol.pruneRule.minimumMedianGain && noProbeLoss;
    })) winner = larger;
  }
  if (!runs.filter(run => run.condition === winner).every(run => run.hardGatesPassed)) return blocked('The winning condition fails a hard gate.');
  return { status: 'decision-candidate', medians, retainedCondition: winner, droppedConditions: conditions.filter(condition => condition !== winner), caveat: 'Verify the indexed evidence before acting. Bundle scores do not identify individual document effects.' };
}

if (require.main === module) {
  const runs = process.argv[2] ? JSON.parse(fs.readFileSync(process.argv[2], 'utf8')) : [];
  const result = scorecard(runs);
  console.log(JSON.stringify(result, null, 2));
  if (result.status === 'no-decision') process.exitCode = 2;
}
module.exports = { scorecard };
