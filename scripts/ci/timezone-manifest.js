'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..', '..');
const probePath = path.join(__dirname, 'tz-probe.js');
const timingReporter = path.join(__dirname, 'test-timing-reporter.js');
const manifestPath = path.join(repoRoot, 'tests', 'timezone-exempt.json');
const outputRoot = process.env.TZ_PROBE_OUTPUT_ROOT || path.join(os.tmpdir(), 'token-monitor-tz-probe');
// The check zone must not be UTC: the probe's parse rule compares a local
// reading with a forced-UTC reading, so only a non-zero-offset zone can expose
// strings that JavaScript parses in local time.
const CHECK_ZONE = 'Asia/Kathmandu';

function normalize(file) {
  return file.split(path.sep).join('/');
}

function collectTestFiles(root = repoRoot) {
  const base = path.join(root, 'tests');
  const files = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.test\.js$/.test(entry.name)) files.push(normalize(path.relative(root, full)));
    }
  }
  walk(base);
  return files.sort();
}

function readManifest(file = manifestPath) {
  if (!fs.existsSync(file)) return [];
  return JSON.parse(fs.readFileSync(file, 'utf8')).sort();
}

function sensitiveFiles(files, exempt) {
  const exemptSet = new Set(exempt);
  return files.filter((file) => !exemptSet.has(file));
}

function quoteNodeOptionsPath(file) {
  // NODE_OPTIONS quoting is not shell quoting: inside double quotes Node's
  // parser treats a backslash as an escape for the next character.
  return `"${file.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function nodeOptionsWithProbe(file, existing = '') {
  if (existing.includes(file)) return existing;
  return `${existing ? `${existing} ` : ''}--require ${quoteNodeOptionsPath(file)}`;
}

function probeNodeOptions() {
  return nodeOptionsWithProbe(probePath, process.env.NODE_OPTIONS || '');
}

function runSuite({ zone, files, probeDir, timingPath }) {
  fs.rmSync(probeDir, { recursive: true, force: true });
  fs.mkdirSync(probeDir, { recursive: true });
  fs.mkdirSync(path.dirname(timingPath), { recursive: true });
  const args = [
    '--test',
    '--test-reporter=spec',
    '--test-reporter-destination=stdout',
    `--test-reporter=${timingReporter}`,
    `--test-reporter-destination=${timingPath}`,
    ...files
  ];
  const env = { ...process.env, TZ: zone, TZ_PROBE_DIR: probeDir, NODE_OPTIONS: probeNodeOptions() };
  delete env.TZ_PROBE_OWNER;
  const result = spawnSync(process.execPath, args, { cwd: repoRoot, env, stdio: 'inherit' });
  return result.status ?? 1;
}

function readProbeRecords(dir) {
  const owners = new Map();
  if (!fs.existsSync(dir)) return owners;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.jsonl')) continue;
    const lines = fs.readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      const entry = JSON.parse(line);
      if (!owners.has(entry.owner)) owners.set(entry.owner, new Set());
      for (const reason of entry.reasons || []) owners.get(entry.owner).add(reason);
    }
  }
  return owners;
}

function readTiming(file) {
  if (!fs.existsSync(file)) return new Map();
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const rows = data.files || [];
  return new Map(rows.map((row) => [row.file, row]));
}

function zoneName(zone) {
  return zone.replace(/[^A-Za-z0-9]+/g, '-');
}

function zoneOffsetIsNonZero(zone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    timeZoneName: 'longOffset'
  }).formatToParts(new Date(0));
  const offset = parts.find((part) => part.type === 'timeZoneName')?.value || '';
  const match = /^GMT([+-])(\d{2}):(\d{2})$/.exec(offset);
  return Boolean(match && (match[2] !== '00' || match[3] !== '00'));
}

function assertNonUtcCheckZone() {
  if (!zoneOffsetIsNonZero(CHECK_ZONE)) throw new Error(`timezone check zone must have a non-zero UTC offset: ${CHECK_ZONE}`);
}

function assertLinuxWritePlatform(platform = process.platform) {
  if (platform !== 'linux') {
    throw new Error(`timezone exemption manifests must be generated on linux, not ${platform}: exemptions are platform-dependent and macOS generation misses Linux-only paths`);
  }
}

function writeManifest() {
  assertLinuxWritePlatform();
  assertNonUtcCheckZone();
  const files = collectTestFiles();
  const zones = [CHECK_ZONE, 'UTC'];
  const byZone = new Map();
  for (const zone of zones) {
    const tag = zoneName(zone);
    const probeDir = path.join(outputRoot, tag);
    const timingPath = path.join(outputRoot, `timing-${tag}.json`);
    const status = runSuite({ zone, files: ['tests/**/*.test.js'], probeDir, timingPath });
    byZone.set(zone, {
      status,
      records: readProbeRecords(probeDir),
      timing: readTiming(timingPath),
      probeDir,
      timingPath
    });
  }

  const exempt = [];
  for (const file of files) {
    let ok = true;
    for (const zone of zones) {
      const data = byZone.get(zone);
      const reasons = data.records.get(file);
      const timing = data.timing.get(file);
      if (!reasons || reasons.size !== 0 || !timing || timing.failed !== 0 || timing.tests <= timing.skipped) {
        ok = false;
        break;
      }
    }
    if (ok) exempt.push(file);
  }
  fs.writeFileSync(manifestPath, `${JSON.stringify(exempt, null, 2)}\n`);
  console.log(`wrote ${normalize(path.relative(repoRoot, manifestPath))}: ${exempt.length}/${files.length} exempt`);
  for (const zone of zones) console.log(`${zone}: suite status ${byZone.get(zone).status}, probe ${byZone.get(zone).probeDir}`);
  return exempt.length === 0 ? 1 : 0;
}

function checkManifest() {
  assertNonUtcCheckZone();
  const files = collectTestFiles();
  const fileSet = new Set(files);
  const exempt = readManifest();
  const missing = exempt.filter((file) => !fileSet.has(file));
  const probeDir = path.join(outputRoot, 'check');
  const timingPath = path.join(outputRoot, 'timing-check.json');
  const status = missing.length === exempt.length ? 1 : runSuite({
    zone: CHECK_ZONE,
    files: exempt.filter((file) => fileSet.has(file)),
    probeDir,
    timingPath
  });
  const records = readProbeRecords(probeDir);
  const timing = readTiming(timingPath);
  const failures = [];
  for (const file of missing) failures.push(`${file}: missing on disk`);
  for (const file of exempt) {
    if (!fileSet.has(file)) continue;
    const reasons = records.get(file);
    const row = timing.get(file);
    if (!reasons) failures.push(`${file}: no probe record`);
    else if (reasons.size) failures.push(`${file}: ${[...reasons].sort().join(', ')}`);
    if (!row) failures.push(`${file}: no timing record`);
    else if (row.failed !== 0) failures.push(`${file}: ${row.failed} failing tests`);
    else if (row.tests <= row.skipped) failures.push(`${file}: no tests executed`);
  }
  if (status !== 0) failures.push(`suite exit status ${status}`);
  if (failures.length) {
    console.error(failures.join('\n'));
    return 1;
  }
  console.log(`timezone exemption check passed for ${exempt.length} files`);
  return 0;
}

function listSensitive() {
  for (const file of sensitiveFiles(collectTestFiles(), readManifest())) console.log(file);
  return 0;
}

function main(argv) {
  if (argv.includes('--write')) return writeManifest();
  if (argv.includes('--check')) return checkManifest();
  if (argv.includes('--list-sensitive')) return listSensitive();
  console.error('usage: node scripts/ci/timezone-manifest.js [--write|--check|--list-sensitive]');
  return 2;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = {
  collectTestFiles,
  sensitiveFiles,
  readProbeRecords,
  assertLinuxWritePlatform,
  quoteNodeOptionsPath,
  nodeOptionsWithProbe
};
