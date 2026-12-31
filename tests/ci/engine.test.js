'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { plan, parseNameStatusZ } = require('../../scripts/ci/plan');
const { evaluate } = require('../../scripts/ci/gate');

function pullRequest(changes, forceFull = false) {
  return plan({ event: 'pull_request', changes, forceFull });
}

test('engine inputs anywhere in the full diff, including old names and deletions, trigger Rust', () => {
  for (const file of ['engine/crates/tm-core/src/lib.rs', 'scripts/engine/targets.js',
    '.github/workflows/engine-build.yml', '.github/workflows/engine-publish.yml', '.gitattributes']) {
    const diff = parseNameStatusZ(['R100', file, 'docs/new.md', 'D', 'src/obsolete.js', ''].join('\0'));
    const result = pullRequest([...Array(500).fill('docs/example.md'), ...diff]);
    assert.equal(result.engineChanged, true, file);
    assert.equal(result.jobs.engine.run, true, file);
  }
});

test('ordinary JS, widget, docs and forced Node matrices spend no time compiling Rust', () => {
  for (const file of ['src/shared/collector.js', 'package.json', 'README.md', 'my-engine/file',
    '.github/workflows/ci.yml', 'tests/engine/targets.test.js']) {
    for (const forceFull of [false, true]) {
      const result = pullRequest([file], forceFull);
      assert.equal(result.engineChanged, false, file);
      assert.equal(result.jobs.engine.run, false, file);
    }
  }
});

test('main uses the same change predicate but leaves the build to the trusted workflow', () => {
  const main = plan({ event: 'push', changes: ['engine/Cargo.toml'] });
  assert.equal(main.engineChanged, true);
  assert.equal(main.jobs.engine.run, false);
  assert.equal(plan({ event: 'push', changes: ['src/app.js'] }).engineChanged, false);
  assert.equal(plan({ event: 'workflow_dispatch' }).jobs.engine.run, true);
});

test('required result verifies both planned engine success and intentional skip', () => {
  for (const file of ['engine/Cargo.lock', 'tests/app.test.js']) {
    const result = pullRequest([file]);
    const needs = Object.fromEntries(['plan', 'test', 'timezones', 'widget'].map(job =>
      [job, { result: result.jobs[job]?.run === false ? 'skipped' : 'success' }]));
    assert.equal(evaluate(result, needs).ok, false);
    for (const status of ['success', 'skipped', 'failure', 'cancelled']) {
      assert.equal(evaluate(result, { ...needs, engine: { result: status } }).ok,
        status === (result.engineChanged ? 'success' : 'skipped'));
    }
    delete result.jobs.engine;
    assert.equal(evaluate(result, { ...needs, engine: { result: 'skipped' } }).ok, false);
  }
});
