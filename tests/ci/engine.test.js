'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { load } = require('js-yaml');
const { plan, parseNameStatusZ } = require('../../scripts/ci/plan');
const { evaluate } = require('../../scripts/ci/gate');

function pullRequest(changes, forceFull = false) {
  return plan({ event: 'pull_request', changes, forceFull });
}

test('release engine builds embed the source hash from the inputs job', () => {
  const workflow = load(readFileSync(require.resolve('../../.github/workflows/engine-build.yml'), 'utf8'));
  const build = workflow.jobs.build.steps.find(step => step.name === 'Build locked engine');
  assert.equal(build.env?.TM_ENGINE_SOURCE_HASH, '${{ needs.inputs.outputs.hash }}');
});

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

test('mixed engine and packaged changes select local Widget staging on both fork PRs and main', () => {
  const packageJson = require('../../package.json');
  const changes = ['engine/crates/tm-cli/src/main.rs', 'src/shared/collector.js'];
  const payload = { pull_request: { head: { repo: { fork: true } } } };
  for (const event of ['pull_request', 'push']) {
    const result = plan({ event, changes, payload, packageJson });
    assert.equal(result.jobs.widget.run, true);
    assert.equal(result.engineChanged, true);
    assert.equal(result.jobs.engine.run, event === 'pull_request');
  }
  const ci = readFileSync(require.resolve('../../.github/workflows/ci.yml'), 'utf8');
  assert.ok(ci.includes('\npermissions:\n  contents: read\n\n'));
  assert.match(ci, /engineChanged: \$\{\{ steps\.plan\.outputs\.engineChanged \}\}/);
  const widget = ci.slice(ci.indexOf('\n  widget:\n'), ci.indexOf('\n  engine:\n'));
  assert.match(widget, /TM_WIDGET_BUILD_ENGINE: \$\{\{ needs\.plan\.outputs\.engineChanged \}\}/);
  assert.match(widget, /if: needs\.plan\.outputs\.engineChanged == 'true'\s+working-directory: engine\s+run: rustup target add aarch64-apple-darwin x86_64-apple-darwin/);
  assert.match(widget, /persist-credentials: false/);
  assert.doesNotMatch(widget, /permissions:|secrets\.|upload-artifact/);
});
