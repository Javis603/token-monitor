'use strict';

// Regression for #2220: on macOS the watch process (chokidar-macos 4.0.3)
// burned 6–10% CPU in uv_timer_stop and uv_fs_stat on machines where agents
// keep appending to SQLite `.db-wal` and Codex `rollout-*.jsonl` files.
// watcherOptions() enabled awaitWriteFinish unconditionally, and chokidar's
// stability check re-arms a 200 ms timer with an fs.stat per poll for as long
// as the file keeps growing — forever, for an append-only file. The collector
// already debounces watch events, so the polling buys nothing.
//
// Deterministic by construction, with no timing threshold to tune: in
// chokidar-macos only `_awaitWriteFinish` stats through the callback form of
// fs.stat, while native-event handling and directory re-reads stat through
// fs/promises. Counting callback fs.stat calls on the file therefore isolates
// the stability poll, and its expected count is exactly zero. A watcher that
// does poll cannot miss it: with writes spaced well under the 500 ms
// stability threshold, every 200 ms interval is one more stat.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const chokidar = require('../../src/shared/fileWatcher');

const { openWatch } = require('../../src/shared/watchPolicy');
const { installSourceEnvGuard } = require('../helpers/sourceEnv');

// A shell that forces polling replaces the native path under test.
installSourceEnvGuard(test, ['CHOKIDAR_USEPOLLING', 'CHOKIDAR_INTERVAL', 'TOKEN_MONITOR_WATCH_POLLING']);

const APPEND_INTERVAL_MS = 100;
const APPENDS = 15;
// Past the stability threshold, so a poll that started with the first append
// is still inside the counted window even if native delivery was slow.
const SETTLE_MS = 700;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('the macOS watcher does not stat-poll a file that keeps being appended', {
  skip: process.platform === 'darwin' ? false : 'macOS loads chokidar-macos; other platforms use chokidar 6',
  timeout: 30_000
}, async (t) => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'tm-watch-awf-'));
  const file = path.join(dir, 'rollout-2025-01-01T00-00-00-1a2b3c4d.jsonl');
  fs.writeFileSync(file, '{"type":"session_meta"}\n');
  const events = [];
  const watcher = openWatch(
    chokidar,
    { dirs: [dir], homeDir: dir, env: {}, clients: '', usePolling: false },
    (event, filePath) => { if (path.resolve(filePath) === file) events.push(event); }
  );
  t.after(async () => {
    await watcher.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => { watcher.once('ready', resolve); watcher.once('error', reject); });

  const stat = fs.stat;
  const polls = [];
  fs.stat = function (target, ...rest) {
    if (path.resolve(String(target)) === file) polls.push(Date.now());
    return stat.call(fs, target, ...rest);
  };
  try {
    for (let i = 0; i < APPENDS; i++) {
      fs.appendFileSync(file, `{"type":"event","n":${i}}\n`);
      await sleep(APPEND_INTERVAL_MS);
    }
    await sleep(SETTLE_MS);
  } finally {
    fs.stat = stat;
  }

  assert.strictEqual(
    polls.length, 0,
    `the watcher stat-polled ${path.basename(file)} ${polls.length} times while it was still being written`
  );
  // The zero above only means something if the watcher really was delivering.
  assert.ok(events.length > 0, `no change event for ${path.basename(file)} during ${APPENDS} appends`);
});
