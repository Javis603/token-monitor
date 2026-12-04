'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const { titleError } = require('../../scripts/ci/check-pr-title');

test('PR titles allow scopes, breaking markers, squash suffixes and localized subjects', () => {
  for (const title of ['fix: repair counts', 'fix(codex): preserve accounts (#123)', 'feat(api)!: replace endpoint', 'chore!: update runtime', 'docs(i18n): 更新說明']) assert.equal(titleError(title), null);
});

test('invalid syntax fails without turning an approximate length preference into a limit', () => {
  for (const title of [null, '', 'various improvements', 'fix:', 'fix: ', 'fix(): empty', 'fix: hello\nworld']) assert.equal(typeof titleError(title), 'string');
  assert.equal(titleError(`fix: ${'a'.repeat(100)}`), null);
});

test('title CLI consumes event JSON and does not require a PR on push events', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-title-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const event = path.join(dir, 'event.json');
  const script = path.resolve(__dirname, '../../scripts/ci/check-pr-title.js');
  for (const [title, status] of [['fix: a valid title', 0], ['not conventional', 1]]) {
    fs.writeFileSync(event, JSON.stringify({ pull_request: { title } }));
    const result = spawnSync(process.execPath, [script], { env: { ...process.env, GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: event }, encoding: 'utf8' });
    assert.equal(result.status, status, result.stderr);
  }
  assert.equal(spawnSync(process.execPath, [script], { env: { ...process.env, GITHUB_EVENT_NAME: 'push', GITHUB_EVENT_PATH: 'missing' } }).status, 0);
  assert.match(fs.readFileSync(path.resolve(__dirname, '../../.github/workflows/ci.yml'), 'utf8'), /node scripts\/ci\/check-pr-title\.js/);
});
