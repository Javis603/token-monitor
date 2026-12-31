'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, hash, randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { DatabaseSync } = require('node:sqlite');
const { stripSessionTextFromDeviceRecord } = require('../shared/usage');
const { redactDailyRangeSnapshot } = require('../shared/fixedRangeSync');
const { retireFixedRangeSnapshot } = require('../shared/fixedRangeUploads');
const { suspendTitlePolicy } = require('../shared/syncContent');

const sections = ['devices', 'fixedRanges', 'projectPages', 'syncSettings', 'syncTitlePolicies'];

const sha256Base64 = typeof hash === 'function'
  ? value => hash('sha256', value, 'base64')
  : value => createHash('sha256').update(value).digest('base64');

// Keep short serialized parts inline and hash longer payloads so the in-memory
// write-diff map does not retain a duplicate full JSON copy of the database.
function partFingerprint(value) {
  return value.length <= 64 ? '=' + value : sha256Base64(value);
}

function validateStore(store) {
  const object = value => value && typeof value === 'object' && !Array.isArray(value);
  if (!object(store) || (store.version !== undefined && store.version !== 1) || !object(store.devices)) {
    throw new Error('Invalid or unsupported Hub snapshot');
  }
  for (const section of sections) {
    if (!Object.hasOwn(store, section)) continue;
    if (!object(store[section]) || !Object.values(store[section]).every(object)) {
      throw new Error('Invalid Hub snapshot section: ' + section);
    }
  }
  if (Object.hasOwn(store, 'subscriptions') && !object(store.subscriptions)) throw new Error('Invalid Hub subscriptions');
  return store;
}

function backupSnapshot(store) {
  const backup = { ...store };
  backup.devices = Object.fromEntries(Object.entries(store.devices).map(([id, device]) =>
    [id, stripSessionTextFromDeviceRecord(device)]));
  backup.syncTitlePolicies = Object.fromEntries(Object.entries(store.syncTitlePolicies || {}).map(([id, policy]) =>
    [id, policy.enabled ? suspendTitlePolicy(policy) : policy]));
  backup.fixedRanges = Object.fromEntries(Object.entries(store.fixedRanges || {}).map(([id, snapshot]) =>
    [id, snapshot.titleGeneration
      ? redactDailyRangeSnapshot(snapshot, store.devices[id]?.periodWindows?.today?.key) || retireFixedRangeSnapshot(snapshot)
      : snapshot]));
  return backup;
}

function documents(store) {
  const root = { ...store };
  const result = new Map();
  result.set('["subscriptions"]', root.subscriptions);
  delete root.subscriptions;
  for (const section of sections) {
    if (!root[section]) continue;
    for (const [id, record] of Object.entries(root[section])) {
      result.set(JSON.stringify([section, id]), record);
    }
    root[section] = {};
  }
  result.set('[]', root);
  return result;
}

function encode(name, record) {
  const [section] = JSON.parse(name);
  const parts = new Map();
  const put = (key, value) => parts.set(JSON.stringify(key), JSON.stringify(value));
  const head = { ...record };
  if (section === 'devices') {
    if (record.periods) {
      head.periods = {};
      for (const [period, source] of Object.entries(record.periods)) {
        const totals = { ...source };
        for (const kind of ['sessions', 'projects']) {
          if (!source[kind]) continue;
          for (const [key, value] of Object.entries(source[kind])) put(['periods', period, kind, key], value);
          totals[kind] = {};
        }
        put(['periods', period], totals);
      }
    }
    if (record.history) {
      head.history = { ...record.history };
      for (const kind of ['daily', 'dailyTotals', 'monthly']) {
        if (!Array.isArray(record.history[kind])) continue;
        head.history[kind] = [];
        record.history[kind].forEach((row, index) => put(['history', kind, index], row));
      }
    }
  } else if (section === 'fixedRanges' || section === 'projectPages') {
    if (record.ranges) {
      head.ranges = {};
      for (const [key, range] of Object.entries(record.ranges)) put(['ranges', key], range);
    }
    if (record.pages) {
      head.pages = record.pages.map(() => []);
      record.pages.forEach((page, index) => {
        const keys = [];
        for (const row of page) {
          const key = row.slice(0, -1);
          keys.push(key);
          put(['detail', ...key], row.at(-1));
        }
        put(['pages', index], keys);
      });
    }
  }
  put([], head);
  return parts;
}

function decode(parts) {
  const record = JSON.parse(parts.get('[]'));
  const details = [];
  for (const [key, value] of parts) {
    const fields = JSON.parse(key);
    if (!fields.length || fields[0] === 'detail') continue;
    if (fields[0] === 'periods' && fields.length === 4) {
      details.push([fields, value]);
      continue;
    }
    if (fields[0] === 'pages') {
      record.pages[fields[1]] = JSON.parse(value).map(identity =>
        [...identity, JSON.parse(parts.get(JSON.stringify(['detail', ...identity])))]);
    } else if (fields[0] === 'history' && ['daily', 'monthly', 'dailyTotals'].includes(fields[1])) {
      record.history[fields[1]][fields[2]] = JSON.parse(value);
    } else if (fields[0] === 'ranges' || fields[0] === 'periods') {
      Object.defineProperty(record[fields[0]], fields[1], {
        value: JSON.parse(value), writable: true, enumerable: true, configurable: true
      });
    } else throw new Error('Invalid Hub record');
  }
  for (const [[, period, kind, key], value] of details) {
    if (!Object.hasOwn(record.periods, period) || !['sessions', 'projects'].includes(kind)) throw new Error('Invalid period detail');
    Object.defineProperty(record.periods[period][kind], key, {
      value: JSON.parse(value), writable: true, enumerable: true, configurable: true
    });
  }
  return record;
}

function readDatabase(database) {
  const raw = new Map();
  for (const { name, part, value } of database.prepare('SELECT name, part, value FROM hub_records ORDER BY rowid').iterate()) {
    if (!raw.has(name)) raw.set(name, new Map());
    raw.get(name).set(part, value);
  }
  const rows = new Map();
  const decodeAndFingerprint = (name) => {
    const parts = raw.get(name);
    const record = decode(parts);
    const fingerprints = new Map();
    for (const [part, value] of parts) fingerprints.set(part, partFingerprint(value));
    rows.set(name, fingerprints);
    raw.delete(name);
    return record;
  };
  const store = decodeAndFingerprint('[]');
  store.subscriptions = decodeAndFingerprint('["subscriptions"]');
  for (const section of sections) {
    if (store[section]) store[section] = Object.create(null);
  }
  for (const name of [...raw.keys()]) {
    const [section, id] = JSON.parse(name);
    if (!sections.includes(section)) throw new Error('Unknown Hub record type');
    store[section][id] = decodeAndFingerprint(name);
  }
  return { store: validateStore(store), rows };
}

function openHubDatabase(file, legacyFile, prepareStore) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let legacy = null;
  if (legacyFile) {
    try { legacy = fs.readFileSync(legacyFile); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  const digest = legacy && createHash('sha256').update(legacy).digest('hex');
  const backup = legacyFile && legacyFile + '.bak';
  let imported;
  if (legacy) {
    try { imported = JSON.parse(legacy.toString('utf8')); } catch {
      throw new Error('Cannot migrate malformed Hub JSON: ' + legacyFile);
    }
    validateStore(imported);
  }
  fs.closeSync(fs.openSync(file, 'a', 0o600));
  const database = new DatabaseSync(file);
  try {
    database.exec('PRAGMA busy_timeout=2000');
    const version = database.prepare('PRAGMA user_version').get().user_version;
    if (version !== 0 && version !== 1) throw new Error('Unsupported Hub database version');
    if (!version && backup && fs.existsSync(backup)) throw new Error('Hub database missing or backup already exists. Check the migration files before starting.');
    if (!version && database.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) throw new Error('Unknown database format');
    if (database.prepare('PRAGMA journal_mode=WAL').get().journal_mode !== 'wal') throw new Error('Hub requires WAL support');
    database.exec('PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON');
    let revision = 0;
    let store;
    let previous = new Map();
    let rows = new Map();
    if (version) {
      const metadata = database.prepare('SELECT revision, digest FROM hub_metadata').get();
      revision = metadata.revision;
      ({ store, rows } = readDatabase(database));
      previous = documents(store);
      if (legacy && metadata.digest !== digest) {
        throw new Error('Both Hub snapshots exist and disagree. Check the JSON and SQLite files before starting.');
      }
    } else {
      store = imported || { version: 1, devices: {} };
      database.exec('BEGIN IMMEDIATE');
      database.exec(`CREATE TABLE hub_records(name TEXT NOT NULL, part TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(name, part));
        CREATE TABLE hub_metadata(revision INTEGER NOT NULL, digest TEXT);
        PRAGMA user_version=1`);
      database.prepare('INSERT INTO hub_metadata VALUES (0, ?)').run(digest);
    }
    const advance = database.prepare('UPDATE hub_metadata SET revision=revision+1 WHERE revision=?');
    const save = database.prepare(`INSERT INTO hub_records VALUES (?, ?, ?)
      ON CONFLICT(name, part) DO UPDATE SET value=excluded.value`);
    const remove = database.prepare('DELETE FROM hub_records WHERE name=? AND part=?');
    const discard = database.prepare('DELETE FROM hub_records WHERE name=?');
    function write(snapshot, initializing = false) {
      const current = documents(snapshot);
      const updated = new Map();
      for (const [name, value] of current) {
        if (previous.get(name) !== value) updated.set(name, encode(name, value));
      }
      const nextFingerprints = new Map();
      if (!initializing) database.exec('BEGIN IMMEDIATE');
      try {
        if (!advance.run(revision).changes) throw new Error('Hub database modified by another connection');
        for (const name of previous.keys()) {
          if (!current.has(name)) discard.run(name);
        }
        for (const [name, parts] of updated) {
          const old = rows.get(name);
          const fingerprints = new Map();
          for (const key of old?.keys() || []) {
            if (!parts.has(key)) remove.run(name, key);
          }
          for (const [key, value] of parts) {
            const fingerprint = partFingerprint(value);
            fingerprints.set(key, fingerprint);
            if (old?.get(key) !== fingerprint) save.run(name, key, value);
          }
          nextFingerprints.set(name, fingerprints);
        }
        if (initializing && legacy && !isDeepStrictEqual(
          JSON.parse(JSON.stringify(readDatabase(database).store)), JSON.parse(JSON.stringify(snapshot))
        )) throw new Error('Hub migration verification failed');
        database.exec('COMMIT');
        revision++;
      } catch (error) {
        if (database.isTransaction) database.exec('ROLLBACK');
        throw error;
      }
      for (const name of previous.keys()) {
        if (!current.has(name)) rows.delete(name);
      }
      for (const [name, fingerprints] of nextFingerprints) rows.set(name, fingerprints);
      previous = current;
    }
    const cleaned = prepareStore(store);
    if (!version || cleaned) write(store, !version);
    else previous = documents(store);
    if (legacy) {
      if (!fs.existsSync(backup)) {
        const temporary = backup + '.' + randomUUID();
        try {
          fs.writeFileSync(temporary, JSON.stringify(backupSnapshot(store)), { flag: 'wx', mode: 0o600, flush: true });
          fs.renameSync(temporary, backup);
        } finally {
          fs.rmSync(temporary, { force: true });
        }
      }
      if (!fs.readFileSync(legacyFile).equals(legacy)) throw new Error('Legacy Hub changed during migration');
      fs.unlinkSync(legacyFile);
      database.exec('UPDATE hub_metadata SET digest=NULL');
    }
    return { store, write, close: () => database.close() };
  } catch (error) {
    database.close();
    throw error;
  }
}

module.exports = { openHubDatabase };
