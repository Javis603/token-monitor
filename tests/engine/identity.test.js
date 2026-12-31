'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { engineHash, engineFiles } = require('../../scripts/engine/identity');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-engine-hash-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function write(name, data) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
  }
  return { root, write };
}

test('identity uses sorted UTF-8 POSIX paths and separate big-endian length frames', t => {
  const { root, write } = fixture(t);
  write('src/b', 'bc');
  write('A', 'a');
  assert.deepEqual(engineFiles(root), ['A', 'src/b']);
  const expected = createHash('sha256').update('tm-engine-v1\0')
    .update(Buffer.from('00000000000000014100000000000000016100000000000000057372632f6200000000000000026263', 'hex'))
    .digest('hex');
  assert.equal(engineHash(root), expected);
  fs.renameSync(path.join(root, 'src/b'), path.join(root, 'src/bb'));
  write('src/bb', 'c');
  assert.notEqual(engineHash(root), expected);
});

test('cache and upstream ledger changes do not affect identity, build inputs do', t => {
  const { root, write } = fixture(t);
  const empty = engineHash(root);
  for (const name of ['target/release/tm-engine', '.cache/x', 'UPSTREAM.md', 'crates/.DS_Store']) write(name, 'local');
  assert.equal(engineHash(root), empty);
  for (const name of ['Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml', 'build-recipe.json', 'crates/x/src/lib.rs']) {
    const before = engineHash(root);
    write(name, 'new');
    assert.notEqual(engineHash(root), before);
  }
});

test('LF and CRLF text hash identically, frozen binary fixtures stay byte-exact', t => {
  const { root, write } = fixture(t);
  write('src/lib.rs', 'é\r\ntext\r\n');
  const windows = engineHash(root);
  write('src/lib.rs', 'é\ntext\n');
  assert.equal(engineHash(root), windows);
  for (const name of ['cache.bin', 'binary.dat']) {
    const prefix = name.endsWith('.bin') ? '' : '\0';
    write(name, prefix + '\r\n');
    const before = engineHash(root);
    write(name, prefix + '\n');
    assert.notEqual(engineHash(root), before);
  }
});

test('identity rejects directory links and linked input roots', t => {
  const { root, write } = fixture(t);
  write('src/lib.rs', 'fn main() {}');
  const alias = path.join(root, 'alias');
  fs.symlinkSync(path.join(root, 'src'), alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => engineHash(root), /Symlink/);
  assert.throws(() => engineHash(alias), /Symlink/);
});
