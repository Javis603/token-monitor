'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const { resolveSqlite, openDb } = require('../../src/shared/sqliteReadOnly');

test('sqliteReadOnly loads node:sqlite lazily when resolveSqlite needs the default module', () => {
  const script = [
    'const Module = require("node:module");',
    'const origLoad = Module._load;',
    'let sqliteLoaded = false;',
    'Module._load = function (request) {',
    '  if (request === "node:sqlite") sqliteLoaded = true;',
    '  return origLoad.apply(this, arguments);',
    '};',
    `const { resolveSqlite } = require(${JSON.stringify(require.resolve('../../src/shared/sqliteReadOnly'))});`,
    'if (sqliteLoaded) process.exit(41);',
    'if (resolveSqlite({ sqlite: null }) !== null || sqliteLoaded) process.exit(42);',
    'const injected = { DatabaseSync: function () {} };',
    'if (resolveSqlite({ sqlite: injected }) !== injected || sqliteLoaded) process.exit(43);'
  ].join('\n');
  const child = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr || `exit status ${child.status}`);
  assert.doesNotMatch(child.stderr, /SQLite is an experimental feature/i);
  assert.equal(resolveSqlite({ sqlite: null }), null);
});

test('read-only SQLite initialization returns an open connection to its caller', () => {
  let connection;
  const statements = [];
  let closes = 0;
  const sqlite = { DatabaseSync: class {
    constructor(file, options) {
      assert.equal(file, 'fixture.sqlite');
      assert.deepEqual(options, { readOnly: true });
      connection = this;
    }
    exec(sql) { statements.push(sql); }
    close() { closes++; }
  } };
  assert.equal(openDb('fixture.sqlite', sqlite), connection);
  assert.deepEqual(statements, [
    'PRAGMA busy_timeout = 250',
    'PRAGMA query_only = ON',
    'PRAGMA temp_store = MEMORY'
  ]);
  assert.equal(closes, 0);
});

for (const failingStatement of ['PRAGMA busy_timeout = 250', 'PRAGMA query_only = ON', 'PRAGMA temp_store = MEMORY']) {
  test(`read-only SQLite closes its connection when ${failingStatement} fails`, () => {
    for (const closeThrows of [false, true]) {
      const initializationError = new Error('initialization failed');
      let closes = 0;
      const sqlite = { DatabaseSync: class {
        exec(sql) { if (sql === failingStatement) throw initializationError; }
        close() {
          closes++;
          if (closeThrows) throw new Error('cleanup failed');
        }
      } };
      assert.throws(() => openDb('fixture.sqlite', sqlite), (error) => error === initializationError);
      assert.equal(closes, 1);
    }
  });
}
