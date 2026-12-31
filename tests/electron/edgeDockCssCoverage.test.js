'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const rendererDir = path.join(__dirname, '..', '..', 'src', 'electron', 'renderer');
const dockCss = path.join(rendererDir, 'edgeDock', 'dock.css');

// `.edge-dock-*` belongs to one page, and that page's own sources are the ones
// that can emit it, so a class no source names is a rule that dresses nothing.
function emittedClasses(dir) {
  const found = new Set();
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      for (const name of emittedClasses(full)) found.add(name);
      continue;
    }
    if (!/\.(?:js|html)$/.test(entry.name)) continue;
    const source = fs.readFileSync(full, 'utf8');
    for (const match of source.matchAll(/edge-dock-[a-z0-9-]+/g)) found.add(match[0]);
    // A shared builder composes `${prefix}-…` classes; a page that hands it an
    // edge-dock prefix renders every suffix the builder emits.
    for (const match of source.matchAll(/prefix: '(edge-dock-[a-z0-9-]+)'/g)) {
      for (const suffix of composedSuffixes()) found.add(`${match[1]}${suffix}`);
    }
  }
  return found;
}

function composedSuffixes() {
  const rows = fs.readFileSync(path.join(rendererDir, 'sessionRows.js'), 'utf8');
  return [...rows.matchAll(/\$\{prefix\}(-[a-z0-9-]+)/g)].map((match) => match[1]);
}

test('every class the dock stylesheet styles is still rendered somewhere', () => {
  // The card was rebuilt on the Limits view's own rows and its own row builders
  // were deleted, but the rules that dressed them stayed behind: they hung off
  // `.edge-dock-account`, a wrapper that no longer existed, so the card's quota
  // grid gap and its tooltip clamp described nothing while reading as if they
  // applied — and the rule above the Codex forecast went missing in a
  // single-account card the same way, because the block that used to carry it
  // was gone. CSS cannot fail, so nothing reported any of it. Comments are
  // stripped first: a selector named in prose is not a rule.
  const css = fs.readFileSync(dockCss, 'utf8').replace(/\/\*[\s\S]*?\*\//g, ' ');
  const declared = new Set(
    (css.match(/\.edge-dock-[a-z0-9-]+/g) || []).map((token) => token.slice(1))
  );
  assert.ok(declared.size > 20, 'the stylesheet should still be the dock sheet');
  const emitted = emittedClasses(rendererDir);
  const dead = [...declared].filter((name) => !emitted.has(name));
  assert.deepEqual(dead, [], `dock.css styles classes nothing renders: ${dead.join(', ')}`);
});

test('the docking preview draws in the default line colour without the app stylesheet', () => {
  const read = (...file) => fs.readFileSync(path.join(rendererDir, ...file), 'utf8');
  assert.deepEqual([...read('edgeDock', 'ghost.html').matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map(([, href]) => href), ['ghost.css']);
  const ghost = read('edgeDock', 'ghost.css');
  const lineColour = (css) => css.match(/--line-rgb: ([^;]+);/)?.[1];
  assert.equal(lineColour(ghost), lineColour(read('styles.css')));
  assert.deepEqual([...new Set([...ghost.matchAll(/var\((--[\w-]+)/g)].map(([, name]) => name))], ['--line-rgb'], 'every variable it uses is its own');
});
