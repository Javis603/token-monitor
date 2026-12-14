// node:test reporter that records where suite time goes, for CI diagnosis.
// Use it next to the normal reporter:
//   node --test --test-reporter=spec --test-reporter-destination=stdout \
//     --test-reporter=./scripts/ci/test-timing-reporter.js \
//     --test-reporter-destination=test-timing.json "tests/**/*.test.js"
// It emits one JSON document. When GITHUB_STEP_SUMMARY is set it also appends
// the slowest files and tests there as a Markdown table.
//
// File time is the per-file summary duration when the runner reports one,
// otherwise the sum of that file's top-level tests (tests in one file run
// serially by default). Nested suites and cases are never added on top of
// their parent, and per-file times are work, not wall time: files overlap
// under --test-concurrency, so their sum is larger than the run's wall clock.
const { appendFileSync } = require('node:fs');
const path = require('node:path');

const TOP = 25;

module.exports = async function* timingReporter(source) {
  const files = new Map();
  const tests = [];
  let run = null;
  const fileEntry = (file) => {
    let entry = files.get(file);
    if (!entry) {
      entry = { topLevelMs: 0, summaryMs: null, tests: 0, failed: 0, skipped: 0 };
      files.set(file, entry);
    }
    return entry;
  };
  for await (const event of source) {
    const data = event.data;
    if (event.type === 'test:summary') {
      if (data.file) fileEntry(data.file).summaryMs = data.duration_ms;
      else run = { durationMs: data.duration_ms, counts: data.counts };
      continue;
    }
    if ((event.type !== 'test:pass' && event.type !== 'test:fail') || !data.file) continue;
    const entry = fileEntry(data.file);
    const isSuite = data.details?.type === 'suite';
    if (!isSuite) {
      entry.tests++;
      if (event.type === 'test:fail') entry.failed++;
      if (data.skip || data.todo) entry.skipped++;
    }
    if (data.nesting === 0) {
      const ms = data.details?.duration_ms ?? 0;
      entry.topLevelMs += ms;
      tests.push({ file: data.file, name: data.name, ms });
    }
  }

  const rel = (file) => path.relative(process.cwd(), file).split(path.sep).join('/');
  const fileRows = [...files]
    .map(([file, e]) => ({
      file: rel(file),
      ms: Math.round(e.summaryMs ?? e.topLevelMs),
      tests: e.tests,
      failed: e.failed,
      skipped: e.skipped,
    }))
    .sort((a, b) => b.ms - a.ms);
  const testRows = tests
    .sort((a, b) => b.ms - a.ms)
    .slice(0, TOP)
    .map((t) => ({ file: rel(t.file), name: t.name, ms: Math.round(t.ms) }));
  const workMs = fileRows.reduce((sum, row) => sum + row.ms, 0);
  const report = {
    node: process.version,
    platform: process.platform,
    tz: process.env.TZ || null,
    wallMs: run ? Math.round(run.durationMs) : null,
    fileWorkMs: workMs,
    counts: run?.counts ?? null,
    files: fileRows,
    slowestTests: testRows,
  };

  if (process.env.GITHUB_STEP_SUMMARY) {
    const s = (ms) => (ms / 1000).toFixed(1);
    const esc = (text) => String(text).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\n/g, ' ');
    const lines = [
      `### Test timing (${process.platform}, Node ${process.version}, TZ=${report.tz ?? 'unset'})`,
      '',
      `Wall ${report.wallMs == null ? '?' : s(report.wallMs)} s; per-file work ${s(workMs)} s across ${fileRows.length} files.`,
      '',
      '| File | Seconds | Tests |',
      '| --- | ---: | ---: |',
      ...fileRows.slice(0, TOP).map((r) => `| ${esc(r.file)} | ${s(r.ms)} | ${r.tests} |`),
      '',
      '| Slowest test | File | Seconds |',
      '| --- | --- | ---: |',
      ...testRows.map((t) => `| ${esc(t.name)} | ${esc(t.file)} | ${s(t.ms)} |`),
      '',
    ];
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n'));
  }
  yield `${JSON.stringify(report, null, 2)}\n`;
}
