'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const recipe = require('../../engine/build-recipe.json');
const {
  TARGETS,
  assetName,
  buildMatrix,
  detectLinuxLibc,
  readElfInterp,
  selectTarget
} = require('../../scripts/engine/targets');

function buildSyntheticElf({ bits = 64, endian = 'le', interp = null } = {}) {
  const is64 = bits === 64;
  const le = endian === 'le';
  const ehdrSize = is64 ? 64 : 52;
  const phentsize = is64 ? 56 : 32;
  // Include a leading PT_LOAD header so PT_INTERP is not at index 0.
  const phnum = interp === null ? 1 : 2;
  const interpBytes = interp === null ? Buffer.alloc(0) : Buffer.from(interp + '\0', 'utf8');
  const phoff = ehdrSize;
  const interpOffset = phoff + phnum * phentsize;
  const buf = Buffer.alloc(interpOffset + interpBytes.length);

  const w16 = (off, val) => (le ? buf.writeUInt16LE(val, off) : buf.writeUInt16BE(val, off));
  const w32 = (off, val) => (le ? buf.writeUInt32LE(val, off) : buf.writeUInt32BE(val, off));
  const w64 = (off, val) => (le ? buf.writeBigUInt64LE(BigInt(val), off) : buf.writeBigUInt64BE(BigInt(val), off));

  buf[0] = 0x7f;
  buf[1] = 0x45; // 'E'
  buf[2] = 0x4c; // 'L'
  buf[3] = 0x46; // 'F'
  buf[4] = is64 ? 2 : 1;
  buf[5] = le ? 1 : 2;
  buf[6] = 1; // EV_CURRENT

  if (is64) {
    w64(32, phoff);
    w16(54, phentsize);
    w16(56, phnum);
  } else {
    w32(28, phoff);
    w16(42, phentsize);
    w16(44, phnum);
  }

  // First program header: PT_LOAD (1)
  w32(phoff, 1);

  if (interp !== null) {
    const base = phoff + phentsize;
    w32(base, 3); // PT_INTERP
    if (is64) {
      w64(base + 8, interpOffset);
      w64(base + 32, interpBytes.length);
    } else {
      w32(base + 4, interpOffset);
      w32(base + 16, interpBytes.length);
    }
    interpBytes.copy(buf, interpOffset);
  }

  return buf;
}

function loadFreshTargets(t) {
  const resolved = require.resolve('../../scripts/engine/targets');
  const previous = require.cache[resolved];
  delete require.cache[resolved];
  t.after(() => {
    if (previous) require.cache[resolved] = previous;
    else delete require.cache[resolved];
  });
  return require(resolved);
}

test('all eight targets map to unique build triples and isolated asset names', () => {
  assert.deepEqual(TARGETS, ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-arm64-musl',
    'linux-x64', 'linux-x64-musl', 'win32-arm64', 'win32-x64']);
  const { include } = buildMatrix();
  assert.equal(new Set(include.map(entry => entry.triple)).size, 8);
  assert.deepEqual(include.map(entry => entry.target), TARGETS);
  for (const { target, asset, binary } of include) {
    const [platform, arch, libc = 'gnu'] = target.split('-');
    assert.equal(selectTarget({ platform, arch, env: {}, libc: () => libc }), target);
    const extension = platform === 'win32' ? '.exe' : '';
    assert.equal(asset, 'tm-engine-' + target + extension);
    assert.equal(binary, 'tm-engine' + extension);
  }
  const toolchain = fs.readFileSync(path.resolve(__dirname, '../../engine/rust-toolchain.toml'), 'utf8');
  assert.ok(toolchain.includes('channel = "' + recipe.rust + '"'));
});

test('Android and Termux are rejected before Linux libc detection', () => {
  const libc = () => assert.fail('must not inspect libc on Android');
  for (const env of [{ ANDROID_ROOT: '/system' }, { PREFIX: '/data/data/com.termux/files/usr' }]) {
    assert.throws(() => selectTarget({ platform: 'linux', arch: 'arm64', env, libc }), /Unsupported/);
  }
  assert.throws(() => selectTarget({ platform: 'android', arch: 'arm64', env: {}, libc }), /Unsupported/);
  assert.throws(() => assetName('android-arm64'), /Unsupported/);
});

test('unsupported platforms, architectures, ABIs and names fail closed', () => {
  assert.throws(() => selectTarget({ platform: 'android', arch: 'x64' }), /Unsupported/);
  assert.throws(() => selectTarget({ platform: 'linux', arch: 'arm64', env: {}, libc: () => 'other' }), /Unsupported/);
  assert.throws(() => selectTarget({ platform: 'darwin', arch: 'ia32' }), /Unsupported/);
  assert.throws(() => assetName('../linux-x64'), /Unsupported/);
});

test('Linux libc detection never calls process.report.getReport()', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-targets-noreport-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const execFile = path.join(dir, 'node');
  fs.writeFileSync(execFile, buildSyntheticElf({ bits: 64, endian: 'le', interp: '/lib64/ld-linux-x86-64.so.2' }));

  const execDescriptor = Object.getOwnPropertyDescriptor(process, 'execPath');
  t.after(() => Object.defineProperty(process, 'execPath', execDescriptor));
  Object.defineProperty(process, 'execPath', { value: execFile, configurable: true });

  t.mock.method(process.report, 'getReport', () => {
    assert.fail('process.report.getReport() must never be called for Linux libc detection');
  });

  const fresh = loadFreshTargets(t);
  assert.equal(fresh.linuxLibc(), 'gnu');
  assert.equal(fresh.selectTarget({ platform: 'linux', arch: 'x64', env: {} }), 'linux-x64');
  assert.equal(fresh.selectTarget({ platform: 'darwin', arch: 'arm64', env: {} }), 'darwin-arm64');
});

test('ELF PT_INTERP detection handles 64-bit, 32-bit, endianness, glibc, NixOS, and musl', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-targets-elf-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const absent = path.join(dir, 'absent');

  const cases = [
    { name: 'elf64-le-glibc-x64', bits: 64, endian: 'le', interp: '/lib64/ld-linux-x86-64.so.2', arch: 'x64', libc: 'gnu', target: 'linux-x64' },
    { name: 'elf64-le-glibc-arm64', bits: 64, endian: 'le', interp: '/lib/ld-linux-aarch64.so.1', arch: 'arm64', libc: 'gnu', target: 'linux-arm64' },
    { name: 'elf64-le-nixos-glibc', bits: 64, endian: 'le', interp: '/nix/store/0123456789abcdef-glibc-2.40-66/lib/ld-linux-x86-64.so.2', arch: 'x64', libc: 'gnu', target: 'linux-x64' },
    { name: 'elf64-le-musl-x64', bits: 64, endian: 'le', interp: '/lib/ld-musl-x86_64.so.1', arch: 'x64', libc: 'musl', target: 'linux-x64-musl' },
    { name: 'elf64-le-musl-arm64', bits: 64, endian: 'le', interp: '/lib/ld-musl-aarch64.so.1', arch: 'arm64', libc: 'musl', target: 'linux-arm64-musl' },
    { name: 'elf64-be-glibc', bits: 64, endian: 'be', interp: '/lib64/ld-linux-x86-64.so.2', arch: 'x64', libc: 'gnu', target: 'linux-x64' },
    { name: 'elf64-be-musl', bits: 64, endian: 'be', interp: '/lib/ld-musl-x86_64.so.1', arch: 'x64', libc: 'musl', target: 'linux-x64-musl' },
    { name: 'elf32-le-glibc', bits: 32, endian: 'le', interp: '/lib/ld-linux-armhf.so.3', arch: 'arm64', libc: 'gnu', target: 'linux-arm64' },
    { name: 'elf32-be-musl', bits: 32, endian: 'be', interp: '/lib/ld-musl-arm.so.1', arch: 'arm64', libc: 'musl', target: 'linux-arm64-musl' }
  ];

  for (const item of cases) {
    const file = path.join(dir, item.name);
    fs.writeFileSync(file, buildSyntheticElf(item));
    assert.equal(readElfInterp(file), item.interp, item.name);
    const detected = detectLinuxLibc({ execPath: file, mapsPath: absent, lddPaths: [], libDirs: [] });
    assert.equal(detected, item.libc, item.name);
    assert.equal(selectTarget({ platform: 'linux', arch: item.arch, env: {}, libc: () => detected }), item.target, item.name);
  }

  const macho = path.join(dir, 'macho');
  fs.writeFileSync(macho, Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x00, 0x00, 0x00, 0x00]));
  assert.equal(readElfInterp(macho), null);
  assert.equal(readElfInterp(absent), null);
});

test('static Linux binaries fall back cleanly through maps, ldd, and lib directories', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-targets-static-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const staticElf = path.join(dir, 'static-node');
  fs.writeFileSync(staticElf, buildSyntheticElf({ bits: 64, endian: 'le', interp: null }));
  assert.equal(readElfInterp(staticElf), null);

  const absent = path.join(dir, 'absent');

  // 1. /proc/self/maps fallback
  const mapsGnu = path.join(dir, 'maps-gnu');
  fs.writeFileSync(mapsGnu, '7f000000-7f001000 r-xp 00000000 08:01 123 /usr/lib/x86_64-linux-gnu/libc.so.6\n');
  assert.equal(detectLinuxLibc({ execPath: staticElf, mapsPath: mapsGnu, lddPaths: [], libDirs: [] }), 'gnu');

  const mapsGnuOld = path.join(dir, 'maps-gnu-old');
  fs.writeFileSync(mapsGnuOld, '7f000000-7f001000 r-xp 00000000 08:01 123 /lib/x86_64-linux-gnu/libc-2.31.so\n');
  assert.equal(detectLinuxLibc({ execPath: staticElf, mapsPath: mapsGnuOld, lddPaths: [], libDirs: [] }), 'gnu');

  const mapsMusl = path.join(dir, 'maps-musl');
  fs.writeFileSync(mapsMusl, '7f000000-7f001000 r-xp 00000000 08:01 123 /lib/ld-musl-x86_64.so.1\n');
  assert.equal(detectLinuxLibc({ execPath: staticElf, mapsPath: mapsMusl, lddPaths: [], libDirs: [] }), 'musl');

  // 2. /usr/bin/ldd and /bin/ldd fallback
  const lddGnu = path.join(dir, 'ldd-gnu');
  fs.writeFileSync(lddGnu, '#!/bin/sh\n# This file is part of the GNU C Library.\n');
  assert.equal(detectLinuxLibc({ execPath: staticElf, mapsPath: absent, lddPaths: [lddGnu], libDirs: [] }), 'gnu');
  assert.equal(detectLinuxLibc({ execPath: staticElf, mapsPath: absent, lddPaths: [absent, lddGnu], libDirs: [] }), 'gnu');

  const lddMusl = path.join(dir, 'ldd-musl');
  fs.writeFileSync(lddMusl, 'musl libc (x86_64)\n');
  assert.equal(detectLinuxLibc({ execPath: staticElf, mapsPath: absent, lddPaths: [lddMusl], libDirs: [] }), 'musl');

  // 3. /lib and /lib64 fallback
  const libMuslDir = path.join(dir, 'lib-musl');
  const libGnuDir = path.join(dir, 'lib-gnu');
  fs.mkdirSync(libMuslDir);
  fs.mkdirSync(libGnuDir);
  fs.writeFileSync(path.join(libMuslDir, 'ld-musl-x86_64.so.1'), '');
  fs.writeFileSync(path.join(libGnuDir, 'ld-linux-x86-64.so.2'), '');

  assert.equal(detectLinuxLibc({ execPath: staticElf, mapsPath: absent, lddPaths: [absent], libDirs: [libMuslDir] }), 'musl');
  assert.equal(detectLinuxLibc({ execPath: staticElf, mapsPath: absent, lddPaths: [absent], libDirs: [absent, libGnuDir] }), 'gnu');
  assert.equal(detectLinuxLibc({ execPath: staticElf, mapsPath: absent, lddPaths: [absent], libDirs: [libMuslDir, libGnuDir] }), 'musl');

  // 4. Default fallback when all local probes are absent
  assert.equal(detectLinuxLibc({ execPath: staticElf, mapsPath: absent, lddPaths: [absent], libDirs: [absent] }), 'musl');
});

test('host linuxLibc() is cached in memory without breaking injected libc overrides', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-targets-cache-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const execFile = path.join(dir, 'node');
  fs.writeFileSync(execFile, buildSyntheticElf({ bits: 64, endian: 'le', interp: '/lib64/ld-linux-x86-64.so.2' }));

  const execDescriptor = Object.getOwnPropertyDescriptor(process, 'execPath');
  t.after(() => Object.defineProperty(process, 'execPath', execDescriptor));
  Object.defineProperty(process, 'execPath', { value: execFile, configurable: true });

  const openSync = fs.openSync;
  let openCount = 0;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (file === execFile) openCount++;
    return openSync(file, ...args);
  });

  const fresh = loadFreshTargets(t);
  assert.equal(fresh.selectTarget({ platform: 'linux', arch: 'x64', env: {} }), 'linux-x64');
  assert.equal(fresh.selectTarget({ platform: 'linux', arch: 'arm64', env: {} }), 'linux-arm64');
  assert.equal(openCount, 1);

  assert.equal(fresh.selectTarget({ platform: 'linux', arch: 'x64', env: {}, libc: () => 'musl' }), 'linux-x64-musl');
  assert.equal(fresh.selectTarget({ platform: 'linux', arch: 'x64', env: {} }), 'linux-x64');
  assert.equal(openCount, 1);
});
