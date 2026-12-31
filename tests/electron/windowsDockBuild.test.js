'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { ensureWindowsDock } = require('../../scripts/build-windows-dock');

function checkout(t, { built, changed }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-windows-dock-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (file, seconds) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), '');
    fs.utimesSync(path.join(root, file), seconds, seconds);
  };
  put('src/windows-dock/NativeCurve.cs', 1000);
  put('src/windows-dock/DockBackdrop.cs', changed);
  if (built !== undefined) put('build/windows-dock/TokenMonitor.DockBackdrop.exe', built);
  return root;
}

for (const [name, times, builds] of [
  ['is missing', { changed: 1000 }, 1],
  ['is older than its sources', { built: 1500, changed: 2000 }, 1],
  ['is up to date', { built: 2500, changed: 2000 }, 0]
]) {
  test(`starting the app on Windows ${builds ? 'builds' : 'keeps'} a dock helper that ${name}`, (t) => {
    const root = checkout(t, times);
    const built = [];
    assert.equal(ensureWindowsDock({ root, platform: 'win32', build: (options) => built.push(options) }), builds === 1);
    assert.deepEqual(built, builds ? [{ root }] : []);
  });
}

test('a helper that cannot be built is reported and does not stop the app', (t) => {
  const warnings = [];
  const build = () => { throw new Error('file in use'); };
  assert.equal(ensureWindowsDock({ root: checkout(t, { changed: 1000 }), platform: 'win32', build, warn: (line) => warnings.push(line) }), false);
  assert.match(warnings.join('\n'), /outdated.*file in use/);
});

test('a checkout without all of the sources is reported and does not stop the app', (t) => {
  const root = checkout(t, { built: 1500, changed: 1000 });
  fs.rmSync(path.join(root, 'src/windows-dock/NativeCurve.cs'));
  const warnings = [];
  assert.equal(ensureWindowsDock({ root, platform: 'win32', build: () => assert.fail(), warn: (line) => warnings.push(line) }), false);
  assert.match(warnings.join('\n'), /NativeCurve\.cs/);
});

test('no other platform builds it', (t) => {
  assert.equal(ensureWindowsDock({ root: checkout(t, { changed: 1000 }), platform: 'darwin', build: () => assert.fail() }), false);
});
