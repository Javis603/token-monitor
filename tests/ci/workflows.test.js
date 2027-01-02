'use strict';

const assert = require('node:assert/strict');
const { readFileSync, readdirSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { load } = require('js-yaml');

const workflowDirectory = path.join(__dirname, '../../.github/workflows');

function readWorkflow(file) {
  return load(readFileSync(path.join(workflowDirectory, file), 'utf8'), { filename: file });
}

test('CodeQL scans Actions, JavaScript and TypeScript, and Rust without builds', () => {
  const { include } = readWorkflow('codeql.yml').jobs.analyze.strategy.matrix;
  assert.deepEqual(include, [
    { language: 'actions', 'build-mode': 'none' },
    { language: 'javascript-typescript', 'build-mode': 'none' },
    { language: 'rust', 'build-mode': 'none' },
  ]);
});

test('every external action and reusable workflow is pinned to a full commit SHA', () => {
  const unpinned = [];
  for (const file of readdirSync(workflowDirectory).filter(file => file.endsWith('.yml'))) {
    const { jobs } = readWorkflow(file);
    for (const [jobId, job] of Object.entries(jobs)) {
      for (const { uses } of [job, ...(job.steps ?? [])]) {
        if (uses !== undefined && !uses.startsWith('./') && !/^[^@]+@[a-f0-9]{40}$/.test(uses)) {
          unpinned.push(`${file} (${jobId}): ${uses}`);
        }
      }
    }
  }
  assert.deepEqual(unpinned, []);
});
