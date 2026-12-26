'use strict';

const fs = require('node:fs');

// Fail the commit to a specific JSON store regardless of its unique staging path.
function failHubReplacement(t, dataFile, failures = Infinity) {
  const rename = fs.renameSync;
  let attempts = 0;
  const mocked = t.mock.method(fs, 'renameSync', (staged, target) => {
    if (target === dataFile && ++attempts <= failures) throw new Error('synthetic replacement failure');
    return rename(staged, target);
  });
  return {
    get attempts() { return attempts; },
    restore: () => mocked.mock.restore()
  };
}

module.exports = { failHubReplacement };
