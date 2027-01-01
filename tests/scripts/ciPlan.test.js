'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const { LEGS, plan, parseNameStatusZ, main } = require('../../scripts/ci/plan');
const { evaluate, main: gateMain } = require('../../scripts/ci/gate');

const packageJson = require('../../package.json');

function pullRequest(changes, extra = {}) {
  return plan({ event: 'pull_request', payload: {}, changes, forceFull: false, packageJson, ...extra });
}

function legCount(result) {
  return result.jobs.test.legs.length;
}

test('docs-only changes select the docs mode and one Ubuntu 24 leg', () => {
  for (const changes of [
    ['docs/architecture.md'],
    ['README.md'],
    ['docs/images/widget.png'],
    ['docs/a.md', 'docs/b.svg', 'AGENTS.md']
  ]) {
    const result = pullRequest(changes);
    assert.equal(result.mode, 'docs');
    assert.equal(legCount(result), 1);
    assert.equal(result.jobs.test.legs[0], 'test (ubuntu-latest, 24)');
    assert.equal(result.jobs.timezones.run, false);
    assert.equal(result.jobs.timezones.reason, 'docs-only change');
    assert.equal(result.jobs.widget.run, false);
    assert.equal(result.jobs.widget.reason, 'docs-only change');
  }
});

test('source, Widget input and non-doc paths select full mode with correct Widget decision', () => {
  const cases = [
    [['src/shared/x.js'], true],
    [['native/macos/Foo.swift'], true],
    [['tests/shared/foo.test.js'], false],
    [['tests/helpers/x.js'], false],
    [['package-lock.json'], true],
    [['electron-builder.env'], true],
    [['.npmrc'], true],
    [['build/icons/icon.png'], true],
    [['.github/workflows/ci.yml'], true],
    [['newdir/thing.txt'], false],
    [['plugins/quota-alerts/README.md'], false],
    [['docs/plugins/examples/x.js'], false],
    [['docs/plugins/examples/README.md'], false],
    [['src/a.js'], false],
    [['docs/a.md', 'src/a.js'], false]
  ];
  for (const [changes, expectedWidget] of cases) {
    const result = pullRequest(changes);
    assert.equal(result.mode, 'full', changes.join(','));
    assert.equal(legCount(result), 5);
    assert.equal(result.jobs.timezones.run, true);
    assert.equal(result.jobs.widget.run, expectedWidget, changes.join(','));
  }
});

test('tests-only non-widget pull request skips the Widget job', () => {
  const result = pullRequest(['tests/shared/foo.test.js']);
  assert.equal(result.jobs.widget.run, false);
  assert.equal(result.jobs.widget.reason, 'no Widget input changed');
});

test('renames consider both old and new paths', () => {
  assert.equal(pullRequest(['docs/a.md', 'src/a.js']).mode, 'full');
  assert.equal(pullRequest(['docs/a.md', 'docs/b.md']).mode, 'docs');
});

test('deletions and large or empty diffs follow the path classification rules', () => {
  assert.equal(pullRequest(['docs/a.md']).mode, 'docs');
  assert.equal(pullRequest(['src/a.js']).mode, 'full');
  const manyDocs = Array.from({ length: 400 }, (_, index) => `docs/generated/page-${index}.md`);
  assert.equal(pullRequest(manyDocs).mode, 'docs');
  const empty = pullRequest([]);
  assert.equal(empty.mode, 'full');
  assert.deepEqual(empty.reasons, ['empty diff']);
});

test('non-pull-request events and CI_FORCE_FULL select the full plan', () => {
  for (const event of ['push', 'workflow_dispatch', 'merge_group']) {
    const result = plan({ event, payload: {}, changes: [], forceFull: false, packageJson });
    assert.equal(result.mode, 'full');
    assert.equal(result.jobs.widget.run, true);
    assert.equal(legCount(result), 5);
  }
  const forced = pullRequest(['docs/a.md'], { forceFull: true });
  assert.equal(forced.mode, 'full');
  assert.equal(forced.jobs.widget.run, true);
  assert.deepEqual(forced.reasons, ['CI_FORCE_FULL=true']);
});

test('fork pull-request payloads behave the same as same-repository payloads', () => {
  const payload = { pull_request: {
    base: { sha: 'a', repo: { full_name: 'upstream/repo' } },
    head: { sha: 'b', repo: { full_name: 'fork/repo' } }
  } };
  const fork = plan({ event: 'pull_request', payload, changes: ['docs/a.md'], forceFull: false, packageJson });
  const same = plan({ event: 'pull_request', payload: {}, changes: ['docs/a.md'], forceFull: false, packageJson });
  assert.deepEqual({ ...fork, changedPaths: undefined }, { ...same, changedPaths: undefined });
});

test('git name-status parser handles ordinary, type-change, rename and copy records', () => {
  const encoded = [
    'A', 'docs/new.md',
    'M', 'src/shared/x.js',
    'D', 'docs/old.md',
    'T', 'scripts/ci/plan.js',
    'R100', 'docs/a.md', 'docs/b.md',
    'C075', 'docs/c.md', 'docs/d.md',
    ''
  ].join('\0');
  assert.deepEqual(parseNameStatusZ(encoded), [
    'docs/new.md', 'src/shared/x.js', 'docs/old.md', 'scripts/ci/plan.js',
    'docs/a.md', 'docs/b.md', 'docs/c.md', 'docs/d.md'
  ]);
  assert.throws(() => parseNameStatusZ(['X', 'x.js', ''].join('\0')), /unsupported git name-status/);
  assert.throws(() => parseNameStatusZ(['U', 'x.js', ''].join('\0')), /unsupported git name-status/);
});

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function tempRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-plan-git-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.email', 'ci@example.test']);
  git(dir, ['config', 'user.name', 'CI Test']);
  fs.copyFileSync(path.join(__dirname, '..', '..', 'package.json'), path.join(dir, 'package.json'));
  write(path.join(dir, 'docs', 'a.md'), '# A\n');
  write(path.join(dir, 'docs', 'delete.md'), '# Delete\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-q', '-m', 'base']);
  const base = git(dir, ['rev-parse', 'HEAD']);
  git(dir, ['checkout', '-q', '-b', 'feature']);
  git(dir, ['mv', 'docs/a.md', 'docs/b.md']);
  fs.rmSync(path.join(dir, 'docs', 'delete.md'));
  git(dir, ['add', '.']);
  git(dir, ['commit', '-q', '-m', 'docs']);
  const head = git(dir, ['rev-parse', 'HEAD']);
  return { dir, base, head };
}

function mainEnv(dir, payload, output, summary) {
  const payloadPath = path.join(dir, 'event.json');
  fs.writeFileSync(payloadPath, JSON.stringify(payload));
  return {
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_EVENT_PATH: payloadPath,
    GITHUB_OUTPUT: output,
    GITHUB_STEP_SUMMARY: summary
  };
}

function pullPayload(base, head) {
  return { pull_request: { base: { sha: base }, head: { sha: head } } };
}

test('main push compares before and after directly, including removed engine files', t => {
  const repo = tempRepo(t);
  write(path.join(repo.dir, 'engine', 'Cargo.toml'), '[workspace]\n');
  git(repo.dir, ['add', 'engine']);
  git(repo.dir, ['commit', '-q', '-m', 'engine']);
  const before = git(repo.dir, ['rev-parse', 'HEAD']);
  const output = path.join(repo.dir, 'output.txt');
  const env = mainEnv(repo.dir, { before, after: repo.base }, output);
  env.GITHUB_EVENT_NAME = 'push';
  assert.equal(main(env, repo.dir), 0);
  const result = fs.readFileSync(output, 'utf8');
  assert.match(result, /^engineChanged=true$/m);
  assert.match(result, /^engine=false$/m);
  const initial = path.join(repo.dir, 'initial.txt');
  const first = mainEnv(repo.dir, { before: '0'.repeat(40), after: before }, initial);
  first.GITHUB_EVENT_NAME = 'push';
  assert.equal(main(first, repo.dir), 0);
  assert.match(fs.readFileSync(initial, 'utf8'), /^engineChanged=true$/m);
});

test('main plans a real git docs-only diff with rename and deletion', t => {
  const repo = tempRepo(t);
  const output = path.join(repo.dir, 'output.txt');
  const summary = path.join(repo.dir, 'summary.md');
  const rc = main(mainEnv(repo.dir, pullPayload(repo.base, repo.head), output, summary), repo.dir);
  assert.equal(rc, 0);
  const lines = fs.readFileSync(output, 'utf8').trim().split('\n');
  const values = Object.fromEntries(lines.map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  assert.equal(values.mode, 'docs');
  assert.equal(values.timezones, 'false');
  assert.equal(values.widget, 'false');
  assert.equal(JSON.parse(values.matrix).include.length, 1);
  assert.deepEqual(JSON.parse(values.matrix).include[0], LEGS[1]);
  const publicPlan = JSON.parse(values.plan);
  assert.equal(publicPlan.mode, 'docs');
  assert.equal(publicPlan.changedCount, 3);
  assert.equal(publicPlan.jobs.test.legs.length, 1);
  assert.equal(publicPlan.jobs.timezones.run, false);
  assert.equal(publicPlan.jobs.widget.run, false);
  const markdown = fs.readFileSync(summary, 'utf8');
  assert.match(markdown, /Changed paths: 3/);
  assert.match(markdown, /docs\/a\.md/);
  assert.match(markdown, /docs\/b\.md/);
  assert.match(markdown, /docs\/delete\.md/);
});

test('main fails when the pull-request payload is missing a base sha', t => {
  const repo = tempRepo(t);
  const output = path.join(repo.dir, 'missing-output.txt');
  const payload = { pull_request: { head: { sha: repo.head } } };
  const rc = main(mainEnv(repo.dir, payload, output, path.join(repo.dir, 'missing-summary.md')), repo.dir);
  assert.equal(rc, 1);
  assert.equal(fs.existsSync(output) && fs.readFileSync(output, 'utf8').includes('mode='), false);
});

test('main fails on a git diff failure without writing success outputs', t => {
  const repo = tempRepo(t);
  const output = path.join(repo.dir, 'bogus-output.txt');
  const payload = pullPayload('0'.repeat(40), repo.head);
  const rc = main(mainEnv(repo.dir, payload, output, path.join(repo.dir, 'bogus-summary.md')), repo.dir);
  assert.equal(rc, 1);
  assert.equal(fs.existsSync(output) && fs.readFileSync(output, 'utf8').includes('mode='), false);
});

function planned(run) {
  return {
    mode: run.timezones || run.widget ? 'full' : 'docs',
    reasons: [],
    changedCount: 1,
    jobs: {
      test: { legs: ['test (ubuntu-latest, 24)'] },
      timezones: { run: run.timezones, reason: 'tz reason' },
      engine: { run: false, reason: 'unchanged' },
      widget: { run: run.widget, reason: 'widget reason' }
    }
  };
}

function results(testResult, timezonesResult, widgetResult, planResult = 'success') {
  return {
    plan: { result: planResult },
    test: { result: testResult },
    timezones: { result: timezonesResult },
    engine: { result: 'skipped' },
    widget: { result: widgetResult }
  };
}

test('gate accepts successful full and docs plans', () => {
  assert.equal(evaluate(planned({ timezones: true, widget: true }), results('success', 'success', 'success')).ok, true);
  assert.equal(evaluate(planned({ timezones: false, widget: false }), results('success', 'skipped', 'skipped')).ok, true);
});

test('gate rejects disagreement between planned jobs and actual results', () => {
  assert.equal(evaluate(planned({ timezones: true, widget: true }), results('success', 'skipped', 'success')).ok, false, 'planned run may not be skipped');
  assert.equal(evaluate(planned({ timezones: false, widget: false }), results('success', 'success', 'skipped')).ok, false, 'planned skip may not run');
  assert.equal(evaluate(planned({ timezones: true, widget: true }), results('failure', 'success', 'success')).ok, false, 'test failure');
  assert.equal(evaluate(planned({ timezones: true, widget: true }), results('success', 'cancelled', 'success')).ok, false, 'cancelled');
  assert.equal(evaluate(planned({ timezones: true, widget: true }), results('success', 'success', 'success', 'failure')).ok, false, 'plan failure');
});

test('gate rejects a failed, missing or malformed plan job', () => {
  assert.equal(evaluate(null, results('success', 'success', 'success')).ok, false);
  assert.equal(evaluate(planned({ timezones: true, widget: true }), {}).ok, false);
  assert.equal(gateMain({ PLAN: '', NEEDS: '{}' }), 1);
  assert.equal(gateMain({ PLAN: '{', NEEDS: '{}' }), 1);
});

test('gate rejects structurally invalid plans even when downstream jobs are skipped', () => {
  const skipped = results('skipped', 'skipped', 'skipped');
  for (const invalid of [
    {},
    { mode: 'docs', jobs: { timezones: { run: false }, widget: { run: false } } },
    { mode: 'docs', jobs: { test: { legs: [] }, timezones: { run: false }, widget: { run: false } } },
    { mode: 'docs', jobs: { test: { legs: ['test (ubuntu-latest, 24)'] }, timezones: { run: 'false' }, widget: { run: false } } },
    { mode: 'docs', jobs: { test: { legs: ['test (ubuntu-latest, 24)'] }, timezones: { run: false }, widget: { run: 0 } } },
    { mode: 'invalid', jobs: { test: { legs: ['test (ubuntu-latest, 24)'] }, timezones: { run: false }, widget: { run: false } } }
  ]) {
    const result = evaluate(invalid, skipped);
    assert.equal(result.ok, false, JSON.stringify(invalid));
    assert.match(result.rows[0].reason, /invalid plan structure/);
  }
});
