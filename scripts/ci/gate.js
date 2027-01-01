'use strict';

const fs = require('node:fs');

function planStructureError(plan) {
  if (!plan || typeof plan !== 'object') return 'plan is not an object';
  if (plan.mode !== 'full' && plan.mode !== 'docs') return 'mode must be full or docs';
  const legs = plan.jobs?.test?.legs;
  if (!Array.isArray(legs) || legs.length === 0 || legs.some((leg) => typeof leg !== 'string')) {
    return 'jobs.test.legs must be a non-empty array of strings';
  }
  if (typeof plan.jobs?.timezones?.run !== 'boolean') return 'jobs.timezones.run must be a boolean';
  if (typeof plan.jobs?.widget?.run !== 'boolean') return 'jobs.widget.run must be a boolean';
  if (typeof plan.jobs?.engine?.run !== 'boolean') return 'jobs.engine.run must be a boolean';
  return null;
}

function evaluate(plan, needs) {
  const rows = [];
  if (!plan || typeof plan !== 'object' || !needs || typeof needs !== 'object' || needs.plan?.result !== 'success') {
    rows.push({ job: 'plan', planned: 'run', actual: needs?.plan?.result || 'missing', reason: 'plan job did not succeed or plan output is missing', ok: false });
    return { ok: false, rows };
  }
  const structureError = planStructureError(plan);
  if (structureError) {
    rows.push({ job: 'plan', planned: 'run', actual: 'invalid', reason: `invalid plan structure: ${structureError}`, ok: false });
    return { ok: false, rows };
  }
  for (const job of ['test', 'timezones', 'widget', 'engine']) {
    const planned = job === 'test'
      ? Array.isArray(plan.jobs?.test?.legs) && plan.jobs.test.legs.length > 0
      : plan.jobs?.[job]?.run === true;
    const expected = planned ? 'success' : 'skipped';
    const actual = needs[job]?.result || 'missing';
    rows.push({
      job,
      planned: planned ? 'run' : 'skipped',
      actual,
      reason: plan.jobs?.[job]?.reason || '',
      ok: actual === expected
    });
  }
  return { ok: rows.every(row => row.ok), rows };
}

function markdown(value) {
  return String(value).replaceAll('|', '\\|');
}

function render(rows) {
  return [
    '| job | planned | actual | reason |',
    '|---|---|---|---|',
    ...rows.map(row => `| ${markdown(row.job)} | ${markdown(row.planned)} | ${markdown(row.actual)} | ${markdown(row.reason)} |`)
  ].join('\n');
}

function main(env = process.env) {
  let plan = null;
  let parseError = null;
  if (!env.PLAN) parseError = 'PLAN is empty';
  else {
    try { plan = JSON.parse(env.PLAN); } catch (error) { parseError = error.message; }
  }
  let needs;
  try { needs = JSON.parse(env.NEEDS || '{}'); } catch (_) { needs = {}; }
  if (parseError) {
    const result = { ok: false, rows: [{ job: 'plan', planned: 'run', actual: 'unavailable', reason: parseError, ok: false }] };
    const table = render(result.rows);
    console.log(table);
    if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `## CI gate\n\n${table}\n`);
    return 1;
  }
  const result = evaluate(plan, needs);
  const table = render(result.rows);
  console.log(table);
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `## CI gate\n\n${table}\n`);
  return result.ok ? 0 : 1;
}

if (require.main === module) process.exitCode = main();

module.exports = { evaluate, main };
