'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const zlib = require('node:zlib');

const { collectUsageOnce } = require('../../src/shared/collector');
const { findDshSessionFile } = require('../../src/shared/providers/dsh/sessionDetail');
const { indexDshSessionHeaders } = require('../../src/shared/providers/dsh/sessionFiles');
const { applySessionMetadata, projectIdentity } = require('../../src/shared/sessionMetadata');
const { projectRowsForPeriod } = require('../../src/electron/renderer/projectRows');

test('DSH usage reaches both project tool and model breakdowns from its transcript cwd', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-dsh-project-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const sessionId = 'session-project';
  const dir = path.join(home, '.dsh', 'sessions', 'opaque-workspace-key', sessionId);
  fs.mkdirSync(dir, { recursive: true });
  const header = {
    type: 'session', version: 4, id: sessionId, createdAt: 1750000000000,
    cwd: 'C:\\work\\Demo', isSeeded: false, delegationDepth: 0
  };
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`)));
  const result = await collectUsageOnce({
    clients: 'dsh', projectsEnabled: true, homeDir: home, env: {},
    allTimeSince: '2024-01-01', commandTimeoutMs: 1000,
    deviceId: 'test-device', agentVersion: 'test',
    limitsEnabled: false, historyEnabled: false,
    sessionMetadataDeps: { dshSessionFileCache: new Map() },
    runTokscale: async () => ({ entries: [
      { client: 'dsh', sessionId, model: 'deepseek-v4.1-flash', input: 100, output: 50, cost: 0.001 },
      { client: 'dsh', sessionId, model: 'deepseek-v4.1', input: 30, output: 20, cost: 0.002 }
    ] }),
    collectWslUsage: async () => ({ bundle: { today: {}, month: {}, allTime: {} }, detected: [] })
  });
  for (const name of ['today', 'month', 'allTime']) {
    const period = result[name];
    assert.equal(period.sessions[`dsh:${sessionId}`].totalTokens, 200, `${name}: DSH usage is collected`);
    const tools = projectRowsForPeriod(period, { clientLabels: { dsh: 'DeepSeek Harness' } });
    assert.equal(tools.length, 1, `${name}: DSH usage must appear in Projects`);
    assert.equal(tools[0].name, 'Demo');
    assert.equal(tools[0].value, 200);
    assert.deepEqual(tools[0].accordionRows.map(({ key, value }) => ({ key, value })), [{ key: 'dsh', value: 200 }]);
    const models = projectRowsForPeriod(period, { shareBy: 'model' });
    assert.equal(models[0].value, 200);
    assert.deepEqual(models[0].accordionRows.map(({ key, value }) => ({ key, value })), [
      { key: 'deepseek-v4.1-flash', value: 150 },
      { key: 'deepseek-v4.1', value: 50 }
    ]);
  }
});

function metadataFixture(t, cwd) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-dsh-project-meta-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const id = 'session-metadata';
  const dir = path.join(home, '.dsh', 'sessions', 'opaque-workspace-key', id);
  fs.mkdirSync(dir, { recursive: true });
  const header = { type: 'session', id, createdAt: 1750000000000, cwd };
  fs.writeFileSync(path.join(dir, 'session.jsonl'), `${JSON.stringify(header)}\n`);
  const dshSessionFileCache = new Map();
  return {
    dir,
    header,
    read(options = {}) {
      const periods = { today: { sessions: { [`dsh:${id}`]: { client: 'dsh', sessionId: id, totalTokens: 200 } } } };
      applySessionMetadata(periods, home, {
        env: {}, dshSessionFileCache, dshDirectoryFingerprintsReliable: false, ...options
      });
      return periods.today.sessions[`dsh:${id}`];
    }
  };
}

test('DSH project metadata survives cached reads and a Projects opt-out', (t) => {
  const fixture = metadataFixture(t, 'C:\\work\\Demo');
  const disabled = fixture.read({ resolveProjects: false });
  assert.ok(disabled.startedAt, 'timestamps remain available with project tracking disabled');
  assert.equal(disabled.projectId, undefined);
  for (let tick = 0; tick < 2; tick += 1) {
    const session = fixture.read();
    assert.equal(session.projectId, projectIdentity('c:/work/demo/').projectId);
    assert.equal(session.projectLabel, 'Demo');
    assert.equal(session.totalTokens, 200);
  }
});

function kettuMetadataFixture(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tm-dsh-kettu-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const primary = path.join(home, '.dsh');
  const profile = path.join(home, '.kettu', 'agents', 'deepseek~one');
  const dshSessionFileCache = new Map();
  let walks = 0;
  function write(root, name, id = 'shared', bucket = name) {
    const dir = path.join(root, 'sessions', bucket, id);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'session.v4.jsonl');
    fs.writeFileSync(file, [
      { type: 'session', id, cwd: `/work/${name}`, createdAt: 1750000000000 },
      { type: 'session/title', data: { title: name } }
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    return file;
  }
  function read(options = {}, extra = {}) {
    const row = { client: 'dsh', sessionId: 'shared' };
    applySessionMetadata({ today: { sessions: { 'dsh:shared': row, ...extra } } }, home, {
      env: {}, dshSessionFileCache,
      indexDshSessionHeaders(opts) {
        walks += 1;
        return indexDshSessionHeaders(opts);
      },
      ...options
    });
    return row;
  }
  return { home, primary, profile, write, read, walks: () => walks };
}

test('DSH metadata follows Kettu profile changes across ticks and keeps scoped homes separate', (t) => {
  const { home, profile, write, read } = kettuMetadataFixture(t);
  write(profile, 'first');
  assert.equal(read().title, 'first');
  assert.equal(read({ scopedHome: true }).title, undefined);
  const moved = path.join(home, 'relocated');
  write(moved, 'second');
  const kettuPaths = { dsh: [{ profile: moved, dirs: [path.join(moved, 'sessions')] }] };
  assert.equal(read({ kettuPaths }).projectLabel, 'second');
  assert.equal(read({ kettuPaths }).title, 'second');
  assert.equal(read({ kettuPaths, scopedHome: true }).title, undefined);
  assert.equal(read({ kettuPaths: {} }).title, undefined);
});

test('DSH metadata follows Session Detail when a primary copy appears or disappears', async (t) => {
  const { home, primary, profile, write, read, walks } = kettuMetadataFixture(t);
  const fallback = write(profile, 'kettu');
  write(primary, 'native', 'other');
  async function check(file, name) {
    assert.equal(await findDshSessionFile('shared', { homeDir: home, env: {} }), file);
    const row = read();
    assert.equal(row.projectLabel, name);
    assert.equal(row.title, name);
    if (!file) return;
    const count = walks();
    assert.equal(read().title, name);
    assert.equal(walks(), count, 'stable roots reuse the header index');
  }
  await check(fallback, 'kettu');
  const native = write(primary, 'native');
  await check(native, 'native');
  fs.unlinkSync(native);
  await check(fallback, 'kettu');
  write(primary, 'native');
  await check(native, 'native');
  fs.unlinkSync(native);
  fs.unlinkSync(fallback);
  await check(null, undefined);
});

test('DSH reselects cached ids when another session triggers a new header index', (t) => {
  const { primary, profile, write, read, walks } = kettuMetadataFixture(t);
  write(profile, 'kettu');
  assert.equal(read().title, 'kettu');
  write(primary, 'native');
  write(primary, 'native', 'new');
  const row = read({}, { 'dsh:new': { client: 'dsh', sessionId: 'new' } });
  assert.equal(row.title, 'native');
  assert.equal(walks(), 2, 'one index for both sessions per tick');
});

test('DSH retries a higher-priority root created while indexing a Kettu session', (t) => {
  const { primary, profile, write, read } = kettuMetadataFixture(t);
  write(profile, 'kettu');
  const options = { dshDirectoryFingerprintsReliable: false };
  assert.equal(read({
    ...options,
    indexDshSessionHeaders(opts) {
      const index = indexDshSessionHeaders(opts);
      write(primary, 'native');
      return index;
    }
  }).title, 'kettu');
  assert.equal(read(options).title, 'native');
});

for (const reliable of [true, false]) {
  test(`DSH retries a failed primary listing with ${reliable ? 'stat' : 'membership'} fingerprints`, (t) => {
    const { primary, profile, write, read, walks } = kettuMetadataFixture(t);
    write(primary, 'native');
    write(profile, 'kettu');
    const root = path.join(primary, 'sessions');
    const readdir = fs.readdirSync;
    let failing = true;
    t.mock.method(fs, 'readdirSync', (dir, options) => {
      if (failing && dir === root && options?.withFileTypes) {
        throw Object.assign(new Error('transient listing failure'), { code: 'EIO' });
      }
      return readdir(dir, options);
    });
    const tick = () => read({ dshDirectoryFingerprintsReliable: reliable });
    assert.equal(tick().title, 'kettu');
    assert.equal(tick().title, 'kettu');
    assert.equal(walks(), 1, 'a failed retry must not rebuild the index');
    failing = false;
    assert.equal(tick().projectLabel, 'native');
    assert.equal(tick().title, 'native');
    assert.equal(walks(), 2, 'recovery rebuilds once without a stat change');
  });
}

test('DSH refreshes the project after a Kettu sessions link is retargeted', (t) => {
  const { home, profile, write, read } = kettuMetadataFixture(t);
  fs.mkdirSync(profile, { recursive: true });
  const link = path.join(profile, 'sessions');
  for (const target of ['first', 'second']) {
    const root = path.join(home, target);
    write(root, target, 'shared', 'same');
    fs.symlinkSync(path.join(root, 'sessions'), link, 'junction');
    assert.equal(read().projectLabel, target);
    fs.unlinkSync(link);
  }
});

test('DSH project metadata uses the preferred generation when it replaces a cached legacy log', (t) => {
  const fixture = metadataFixture(t, '/work/stale');
  assert.equal(fixture.read().projectLabel, 'stale');
  fs.writeFileSync(path.join(fixture.dir, 'session.v4.jsonl'), `${JSON.stringify({ ...fixture.header, cwd: '/work/current' })}\n`);
  for (let tick = 0; tick < 2; tick += 1) {
    const session = fixture.read();
    assert.equal(session.projectId, projectIdentity('/work/current').projectId);
    assert.equal(session.projectLabel, 'current');
  }
});

test('DSH without a valid cwd never treats its directory bucket as a project', (t) => {
  for (const cwd of [undefined, '', '  ', null, 42, { path: '/work/not-a-string' }]) {
    const session = metadataFixture(t, cwd).read();
    assert.ok(session.startedAt);
    assert.equal(session.totalTokens, 200);
    assert.equal(session.projectId, undefined);
    assert.equal(session.projectLabel, undefined);
  }
});

test('DSH header recovery does not attribute usage to a different session', (t) => {
  const fixture = metadataFixture(t, undefined);
  const file = path.join(fixture.dir, 'session.jsonl');
  fs.writeFileSync(file, '{"type":"session"\n');
  assert.equal(fixture.read().projectId, undefined);
  fs.writeFileSync(file, `${JSON.stringify({ ...fixture.header, id: 'another-session', cwd: '/work/other' })}\n`);
  assert.equal(fixture.read().projectId, undefined);
});
