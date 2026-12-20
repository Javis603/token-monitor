'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const css = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'electron', 'renderer', 'styles.css'), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '');

// The window is transparent, so a backdrop blur on the outer surfaces samples
// only empty pixels and draws nothing. Chromium still re-filters the whole
// window on every frame anything animates: on Windows a running session's
// state mark kept the GPU around 50% busy until this blur was removed.
test('the window-sized surfaces carry no backdrop blur', () => {
  const blocks = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)];
  const windowSurface = /\.(?:shell|floating-bubble-tab)(?![\w-])[^\s>+~]*$/;
  const activeBackdropFilter = /(?:^|;)\s*(?:-webkit-)?backdrop-filter\s*:(?!\s*none\s*(?:!important\s*)?(?:;|$))[^;]+/i;
  const offenders = blocks
    .filter(([, selectors, body]) => activeBackdropFilter.test(body)
      && selectors.split(',').some((selector) => windowSurface.test(selector.trim())))
    .map(([, selectors]) => selectors.trim());
  assert.deepEqual(offenders, []);
});
