'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { generatedFiles, ownedFiles } = require('../../scripts/sync-ios-vendors');

const root = path.resolve(__dirname, '..', '..');

test('the iOS vendor catalog matches the desktop tables', () => {
  const files = generatedFiles();
  const stale = [...files]
    .filter(([file, content]) => !fs.existsSync(path.join(root, file))
      || fs.readFileSync(path.join(root, file), 'utf8') !== content)
    .map(([file]) => file);
  const orphaned = ownedFiles().filter((file) => !files.has(file));
  assert.deepEqual([...stale, ...orphaned], [], 'run `npm run sync:ios`');
});
