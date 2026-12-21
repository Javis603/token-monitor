'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '../..');
const main = fs.readFileSync(path.join(ROOT, 'src/electron/main.js'), 'utf8');
const agent = fs.readFileSync(path.join(ROOT, 'src/agent/agent.js'), 'utf8');

test('clearing retained session usage also clears retained daily history', () => {
  assert.match(main, /sessionUsageArchiveStore\.clear\(\);\s*clearDailyHistoryArchive\(\);/);
});

test('clear waits for outstanding anchor writes before removing the warm-start snapshot', () => {
  const start = main.indexOf("ipcMain.handle('sessionUsageArchive:clear'");
  const handler = main.slice(start, main.indexOf('\n  });', start));
  const workerIdle = handler.indexOf('await whenUsageHostsIdle()');
  const hostIdle = handler.indexOf('await host?.whenIdle()');
  const remove = handler.indexOf("fs.rmSync(path.join(sharedDataDir(), 'collector-anchor.json'), { force: true })");
  for (const stop of ['stopLocalCollector()', 'stopSyncCollector()']) {
    const index = handler.indexOf(stop);
    assert.ok(index >= 0 && index < workerIdle && index < hostIdle, `${stop} must precede both idle waits`);
  }
  assert.ok(workerIdle < remove && hostIdle < remove);
  assert.ok(remove < handler.indexOf('return { ok: true }'));
  assert.ok(remove < handler.indexOf('startMode()'));
});

test('the headless agent retains daily history without mutating storage in dry-run mode', () => {
  assert.match(agent, /dailyHistoryArchiveEnabled:\s*sessionUsageArchiveEnabled/);
  assert.match(agent, /dailyHistoryArchiveWriteEnabled:\s*!dryRun/);
});

test('all agent scans claim ownership before seeding or collecting', () => {
  const ownership = agent.indexOf('.claimCollector()');
  const oneShot = agent.indexOf('if (once) {');
  assert.ok(ownership >= 0);
  assert.ok(oneShot >= 0);
  assert.ok(ownership < agent.indexOf('seedAgentClients(clientsCsv'));
  assert.ok(ownership < oneShot);
});
