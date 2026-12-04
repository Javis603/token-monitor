'use strict';

const fs = require('node:fs');

function titleError(title) {
  if (typeof title !== 'string' || !/^[a-z][a-z0-9-]*(?:\([^()\r\n]+\))?!?: \S[^\r\n]*$/.test(title)) {
    return 'PR titles must use <type>(<optional scope>): <subject>.';
  }
  return null;
}

if (require.main === module && process.env.GITHUB_EVENT_NAME === 'pull_request') {
  const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const error = titleError(event.pull_request?.title);
  if (error) {
    console.error(error);
    process.exitCode = 1;
  }
}

module.exports = { titleError };
