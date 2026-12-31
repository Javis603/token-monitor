'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const LEGS = Object.freeze([
  { os: 'ubuntu-latest', 'node-version': '22.22.0' },
  { os: 'ubuntu-latest', 'node-version': '24', coverage: true, static: true },
  { os: 'macos-latest', 'node-version': '24' },
  { os: 'windows-latest', 'node-version': '22.22.0' },
  { os: 'windows-latest', 'node-version': '24' }
]);

const WIDGET_INPUTS = Object.freeze([
  'package-lock.json',
  'electron-builder.env',
  '.npmrc',
  'build/**',
  'native/macos/**',
  'tests/mac-widget/**',
  'tests/electron/macWidget*',
  'tests/electron/macosProvisioning*',
  'tests/shared/macWidget*',
  'scripts/build-macos-widget.js',
  'scripts/build-windows-dock.js',
  'scripts/macos-*.js',
  'scripts/sign-macos-with-widget.js',
  'scripts/verify-macos-widget-app.js',
  'scripts/TokenMonitorWidgetReloader.swift',
  'scripts/electron-builder*.js',
  'scripts/ensure-vendored-tokscale.js',
  'scripts/vendoredTokscale.js',
  'scripts/vendor/**',
  'assets/**',
  '.github/workflows/ci.yml',
  'scripts/ci/**'
]);

const DOC_EXTENSIONS = new Set(['.md', '.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp']);

function normalizePath(file) {
  return String(file).replace(/\\/g, '/').replace(/^\.\//, '');
}

function isDocPath(file) {
  const normalized = normalizePath(file);
  if (normalized.startsWith('docs/plugins/examples/')) return false;
  if (normalized.startsWith('docs/')) return DOC_EXTENSIONS.has(path.posix.extname(normalized));
  return !normalized.includes('/') && normalized.endsWith('.md');
}

function hasGlobMagic(pattern) {
  return /[*?[\]{}]/.test(pattern);
}

function matchesInput(file, pattern) {
  const normalizedFile = normalizePath(file);
  const normalizedPattern = normalizePath(pattern).replace(/\/$/, '');
  if (!normalizedPattern || normalizedPattern.startsWith('!')) return false;
  if (normalizedFile === normalizedPattern) return true;
  if (path.matchesGlob(normalizedFile, normalizedPattern)) return true;
  return !hasGlobMagic(normalizedPattern) && normalizedFile.startsWith(`${normalizedPattern}/`);
}

function widgetInputs(packageJson) {
  const packaged = Array.isArray(packageJson?.build?.files) ? packageJson.build.files.filter(entry => typeof entry === 'string') : [];
  return [...packaged, ...WIDGET_INPUTS];
}

function isWidgetInput(file, packageJson) {
  return widgetInputs(packageJson).some(pattern => matchesInput(file, pattern));
}

function legName(leg) {
  return `test (${leg.os}, ${leg['node-version']})`;
}

function isEngineInput(file) {
  return file === '.gitattributes' || file.startsWith('engine/') || file.startsWith('scripts/engine/') ||
    /^\.github\/workflows\/engine-.*\.ya?ml$/.test(file);
}

function plan({ event, payload: _payload, changes, forceFull, packageJson }) {
  const reasons = [];
  const changed = Array.isArray(changes) ? changes.map(normalizePath) : [];
  // Main builds once in engine-publish. Reuse the same complete diff there,
  // avoiding GitHub's path filter limit and duplicate matrices on a main push.
  const engineChanged = changed.some(isEngineInput);
  const engineRun = event === 'workflow_dispatch' || (event === 'pull_request' && engineChanged);
  let mode = 'full';
  let triggerReason = null;

  if (forceFull) triggerReason = 'CI_FORCE_FULL=true';
  else if (event !== 'pull_request') triggerReason = `trigger: ${event || 'unknown'}`;
  else if (changed.length === 0) triggerReason = 'empty diff';
  else if (changed.every(isDocPath)) mode = 'docs';

  if (triggerReason) reasons.push(triggerReason);
  else if (mode === 'docs') reasons.push('docs-only change');
  else reasons.push('non-doc path changed');

  const legs = mode === 'docs' ? [LEGS[1]] : LEGS;
  const timezonesRun = mode === 'full';
  let widgetRun;
  let widgetReason;
  if (mode === 'docs') {
    widgetRun = false;
    widgetReason = 'docs-only change';
  } else if (event !== 'pull_request' || forceFull) {
    widgetRun = true;
    widgetReason = triggerReason;
  } else if (changed.some(file => isWidgetInput(file, packageJson))) {
    widgetRun = true;
    widgetReason = 'Widget input changed';
  } else {
    widgetRun = false;
    widgetReason = 'no Widget input changed';
  }

  return {
    mode,
    reasons,
    engineChanged,
    changedCount: changed.length,
    changedPaths: changed,
    jobs: {
      engine: {
        run: engineRun,
        reason: event === 'workflow_dispatch' ? 'manual run' : !engineChanged ? 'no engine input changed'
          : engineRun ? 'engine input changed' : 'handled by engine-publish'
      },
      test: { legs: legs.map(legName) },
      timezones: { run: timezonesRun, reason: timezonesRun ? reasons[0] : 'docs-only change' },
      widget: { run: widgetRun, reason: widgetReason }
    }
  };
}

function parseNameStatusZ(output) {
  const tokens = Buffer.isBuffer(output) ? output.toString('utf8').split('\0') : String(output).split('\0');
  if (tokens.at(-1) === '') tokens.pop();
  const files = [];
  for (let index = 0; index < tokens.length;) {
    const status = tokens[index++];
    if (!status) continue;
    const letter = status[0];
    if ('AMDT'.includes(letter)) {
      if (index >= tokens.length) throw new Error(`truncated git name-status entry: ${status}`);
      files.push(tokens[index++]);
    } else if (letter === 'R' || letter === 'C') {
      if (index + 1 >= tokens.length) throw new Error(`truncated git name-status rename entry: ${status}`);
      files.push(tokens[index++], tokens[index++]);
    } else {
      throw new Error(`unsupported git name-status status: ${status}`);
    }
  }
  return files;
}

function changedPaths(base, head, cwd, range = '...') {
  // On branch creation there is no prior tree. Every file is an addition.
  const newBranch = range === '..' && /^0+$/.test(base);
  const args = newBranch ? ['ls-tree', '-r', '-z', '--name-only', head]
    : ['diff', '--name-status', '-z', '-M', '--no-color', `${base}${range}${head}`];
  const result = spawnSync('git', args, {
    cwd,
    maxBuffer: 1024 * 1024 * 1024
  });
  if (result.error || result.status !== 0) {
    const detail = result.stderr ? String(result.stderr).trim() : result.error?.message;
    throw new Error(`git diff failed${detail ? `: ${detail}` : ''}`);
  }
  return newBranch ? result.stdout.toString('utf8').split('\0').filter(Boolean) : parseNameStatusZ(result.stdout);
}

function markdown(value) {
  return String(value).replaceAll('|', '\\|');
}

function writeSummary(summaryPath, result) {
  if (!summaryPath) return;
  const lines = [
    '## CI plan',
    '',
    `Changed paths: ${result.changedCount}`,
    '',
    '| job/leg | result | reason |',
    '|---|---|---|'
  ];
  const plannedTests = new Set(result.jobs.test.legs);
  for (const leg of LEGS) {
    const name = legName(leg);
    lines.push(`| ${markdown(name)} | ${plannedTests.has(name) ? 'run' : 'skipped'} | ${markdown(result.reasons.join('; '))} |`);
  }
  for (const job of ['timezones', 'widget', 'engine']) {
    const row = result.jobs[job];
    lines.push(`| ${job} | ${row.run ? 'run' : 'skipped'} | ${markdown(row.reason || '')} |`);
  }
  if (result.changedPaths.length) {
    lines.push('', '### First changed paths', '');
    for (const file of result.changedPaths.slice(0, 50)) lines.push(`- \`${file}\``);
  }
  fs.appendFileSync(summaryPath, `${lines.join('\n')}\n`);
}

function writeOutputs(outputPath, result, summaryPath) {
  const matrix = { include: result.mode === 'docs' ? [LEGS[1]] : LEGS };
  const publicPlan = {
    mode: result.mode,
    reasons: result.reasons,
    changedCount: result.changedCount,
    engineChanged: result.engineChanged,
    jobs: result.jobs
  };
  const lines = [
    `mode=${result.mode}`,
    `matrix=${JSON.stringify(matrix)}`,
    `timezones=${result.jobs.timezones.run}`,
    `widget=${result.jobs.widget.run}`,
    `engineChanged=${result.engineChanged}`,
    `engine=${result.jobs.engine.run}`,
    `plan=${JSON.stringify(publicPlan)}`
  ];
  fs.appendFileSync(outputPath, `${lines.join('\n')}\n`);
  writeSummary(summaryPath, { ...result, changedPaths: result.changedPaths || [] });
}

function readPayload(file) {
  if (!file) throw new Error('GITHUB_EVENT_PATH is not set');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function main(env = process.env, cwd = process.cwd()) {
  try {
    const event = env.GITHUB_EVENT_NAME || '';
    const payload = ['pull_request', 'push'].includes(event) ? readPayload(env.GITHUB_EVENT_PATH) : {};
    let changes = [];
    if (event === 'pull_request') {
      const base = payload.pull_request?.base?.sha;
      const head = payload.pull_request?.head?.sha;
      if (!base || !head) throw new Error('pull_request payload is missing base or head sha');
      changes = changedPaths(base, head, cwd);
    } else if (event === 'push') {
      if (!payload.before || !payload.after) throw new Error('push payload is missing before or after sha');
      changes = changedPaths(payload.before, payload.after, cwd, '..');
    }
    const packageJson = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'));
    const result = plan({ event, payload, changes, forceFull: env.CI_FORCE_FULL === 'true', packageJson });
    if (!env.GITHUB_OUTPUT) throw new Error('GITHUB_OUTPUT is not set');
    writeOutputs(env.GITHUB_OUTPUT, result, env.GITHUB_STEP_SUMMARY);
    return 0;
  } catch (error) {
    console.error(error.message);
    return 1;
  }
}

if (require.main === module) process.exitCode = main();

module.exports = {
  LEGS,
  WIDGET_INPUTS,
  plan,
  parseNameStatusZ,
  isDocPath,
  isWidgetInput,
  main
};
