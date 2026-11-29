'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const rendererDir = path.join(__dirname, '..', '..', 'src', 'electron', 'renderer');
const read = (name) => fs.readFileSync(path.join(rendererDir, name), 'utf8');

// The Sessions list (home and dashboard) and the Edge Dock draw the same state
// glyphs from sessionStateMarkup, each under its own class prefix.
const SURFACES = [
  { file: 'styles.css', prefix: 'home-session', container: 'home-session-state', keyframes: 'session-ring-turn' },
  { file: path.join('edgeDock', 'dock.css'), prefix: 'edge-dock-session', container: 'edge-dock-session-dot', keyframes: 'edge-dock-session-ring-turn' },
];

for (const { file, prefix, container, keyframes } of SURFACES) {
  const css = read(file);
  const rule = (selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return css.match(new RegExp(`(?:^|\\n)${escaped} \\{([^}]*)\\}`))?.[1] || '';
  };
  const state = (name, part) => `.${container}[data-state="${name}"] .${prefix}-${part}`;

  test(`${file}: the running ring animates transform only and closes into the ended check`, () => {
    // No SMIL asset behind a mask: that kept the main thread restyling every frame.
    assert.doesNotMatch(css, new RegExp(`\\.${prefix}-spin[^{]*\\{[^}]*spinner\\.svg`));
    // Two arcs on different easings make the gap breathe; transform is the only
    // animated property, so the compositor can run it. They are paused unless
    // running, so a hidden or finished ring keeps no animation alive.
    const arc = rule(`.${prefix}-spin-arc`);
    assert.match(arc, /stroke-dasharray: 80 20;/);
    assert.match(arc, new RegExp(`animation: ${keyframes} 2\\.6s [^;]* infinite paused;`));
    assert.match(rule(`.${prefix}-spin-arc + .${prefix}-spin-arc`), /animation-timing-function:/);
    assert.match(rule(state('running', 'spin-arc')), /animation-play-state: running;/);
    assert.match(css, new RegExp(`@keyframes ${keyframes} \\{ to \\{ transform: rotate\\(360deg\\); \\} \\}`));
    // Ending a turn closes the gap in place and only then draws the tick.
    assert.match(rule(state('ended', 'spin-arc')), /stroke-dasharray: 100 0;/);
    assert.match(rule(`.${prefix}-check`), /stroke-dasharray: 1; stroke-dashoffset: 1;/);
    const tick = rule(state('ended', 'check'));
    assert.match(tick, /stroke-dashoffset: 0;/);
    assert.match(tick, /transition: stroke-dashoffset 0\.42s 0\.34s /);
    // Monochrome: primary ink while running, muted once ended.
    assert.match(rule(`.${prefix}-spin`), /color: var\(--text\);/);
    assert.match(css, new RegExp(`\\n\\.${container}\\[data-state="ended"\\] \\.${prefix}-spin \\{ color: var\\(--muted\\); \\}`));
  });

  test(`${file}: every state change animates instead of swapping glyphs with display`, () => {
    // Hiding with display would cut every transition, so the stacked glyphs are
    // positioned only and revealed with opacity and transform.
    assert.doesNotMatch(rule(`.${container} > *`), /display:/);
    assert.doesNotMatch(css, new RegExp(`\\.${container}\\[data-state="[a-z]+"\\] \\.${prefix}-[a-z]+[^{]*\\{[^}]*display: block`));
    // The ring folds away for waiting and idle, and stands for running and ended.
    assert.match(rule(`.${prefix}-spin`), /opacity: 0;\s*transform: scale\(0\.3\);/);
    assert.match(css, new RegExp(`\\.${container}\\[data-state="running"\\] \\.${prefix}-spin,\\n\\.${container}\\[data-state="ended"\\] \\.${prefix}-spin \\{ opacity: 1; transform: none; \\}`));
    // Waiting keeps its original bars and draws them in after the ring folds.
    assert.match(rule(`.${prefix}-waiting`), /color: var\(--orange\);/);
    assert.match(rule(`.${prefix}-waiting path`), /stroke-dasharray: 1; stroke-dashoffset: 1;/);
    assert.match(rule(`.${container}[data-state="waiting"] .${prefix}-waiting path`), /stroke-dashoffset: 0;[\s\S]*transition: stroke-dashoffset 0\.38s 0\.16s /);
    // Idle keeps its original dot, which settles out of the folding ring.
    assert.match(rule(`.${prefix}-idle`), /opacity: 0; transform: scale\(2\.2\);/);
    assert.match(rule(state('idle', 'idle')), /opacity: 1;\s*transform: none;/);
  });
}

test('every surface builds its state mark from the shared markup', () => {
  const { sessionStateMarkup } = require('../../src/shared/sessionLive');
  const markup = sessionStateMarkup({ spin: 'home-session-spin', arc: 'home-session-spin-arc', check: 'home-session-check', idle: 'home-session-idle', waiting: 'home-session-waiting' });
  // Each arc is an HTML <span> around its <svg>: the span is what rotates, because
  // Chromium only runs the transform animation on the compositor for an HTML box.
  assert.match(markup, /^<span class="home-session-spin">(<span class="home-session-spin-arc"><svg [^>]*><circle [^>]*\/><\/svg><\/span>){2}<svg class="home-session-check"[^>]*><path [^>]*\/><\/svg><\/span>/);
  // The original waiting bars, measured as one path so they can draw in.
  assert.match(markup, /<svg class="home-session-waiting"[^>]*stroke-width="3"[^>]*><path d="M8 5v14M16 5v14" pathLength="1"\/><\/svg>$/);
  for (const file of ['app.js', path.join('dashboard', 'dashboard.js'), path.join('edgeDock', 'dock.js')]) {
    assert.match(read(file), /sessionStateMarkup\(\{\s*spin: '([a-z-]+)',\s*arc: '\1-arc',/, `${file} uses the shared markup and names its arc class`);
  }
});

test('the dashboard keeps its state node when a session changes state in place', () => {
  // Replacing the node would skip the ring's transition; the markup is the same
  // for every state, so only the attribute needs to change.
  const dashboard = read(path.join('dashboard', 'dashboard.js'));
  assert.match(dashboard, /if \(stateNode && stateNode\.dataset\.state !== s\.activityState\) stateNode\.dataset\.state = s\.activityState;/);
  assert.doesNotMatch(dashboard, /stateNode\.replaceWith/);
});

test('a dashboard rebuild starts changed state marks from their previous state', () => {
  // A finishing session moves below the live ones, so the panel is rebuilt and
  // its marks are fresh nodes. The ones that changed must render their previous
  // state once before switching, or the ring would pop to "ended" unanimated.
  const source = read(path.join('dashboard', 'dashboard.js'));
  const body = source.slice(source.indexOf('function replaySessionStateChanges('), source.indexOf('\nfunction sessionRowParts('));
  const replay = new vm.Script(`${body}\nreplaySessionStateChanges;`).runInNewContext({});
  const mark = (key, state) => ({ dataset: { state }, closest: () => ({ dataset: { sessionKey: key } }) });
  const finished = mark('codex:a', 'ended');
  const unchanged = mark('codex:b', 'waiting');
  const added = mark('codex:c', 'running');
  let atFlush = null;
  const container = {
    querySelectorAll: () => [finished, unchanged, added],
    get offsetWidth() { atFlush = [finished.dataset.state, unchanged.dataset.state, added.dataset.state]; return 0; },
  };
  replay(container, new Map([['codex:a', 'running'], ['codex:b', 'waiting']]));
  assert.deepEqual(atFlush, ['running', 'waiting', 'running'], 'the previous state is committed before the change');
  assert.deepEqual([finished.dataset.state, unchanged.dataset.state, added.dataset.state], ['ended', 'waiting', 'running']);
});
