// @ts-check
'use strict';

const fs = require('node:fs');
const recipe = require('../../engine/build-recipe.json');

const TARGETS = Object.freeze(Object.keys(recipe.targets));
const PT_INTERP = 3;

/** @param {string} target */
function assetName(target) {
  if (!TARGETS.includes(target)) throw new Error('Unsupported engine target: ' + target);
  return recipe.binary + '-' + target + (target.startsWith('win32-') ? '.exe' : '');
}

/** @param {number} fd @param {number} offset @param {number} length */
function readExact(fd, offset, length) {
  const buffer = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const bytesRead = fs.readSync(fd, buffer, total, length - total, offset + total);
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  return buffer.subarray(0, total);
}

/**
 * Read the ELF PT_INTERP interpreter path from an executable, or null if absent/non-ELF.
 * @param {string} execPath
 * @returns {string | null}
 */
function readElfInterp(execPath) {
  let fd;
  try {
    fd = fs.openSync(execPath, 'r');
    const ehdr = readExact(fd, 0, 64);
    if (ehdr.length < 52 || ehdr[0] !== 0x7f || ehdr[1] !== 0x45 || ehdr[2] !== 0x4c || ehdr[3] !== 0x46) {
      return null;
    }
    const is64 = ehdr[4] === 2;
    const is32 = ehdr[4] === 1;
    const le = ehdr[5] === 1;
    const be = ehdr[5] === 2;
    if ((!is64 && !is32) || (!le && !be) || (is64 && ehdr.length < 64)) return null;

    const u16 = (/** @type {Buffer} */ b, /** @type {number} */ o) => (le ? b.readUInt16LE(o) : b.readUInt16BE(o));
    const u32 = (/** @type {Buffer} */ b, /** @type {number} */ o) => (le ? b.readUInt32LE(o) : b.readUInt32BE(o));
    const u64 = (/** @type {Buffer} */ b, /** @type {number} */ o) => {
      const value = le ? b.readBigUInt64LE(o) : b.readBigUInt64BE(o);
      return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : -1;
    };

    const phoff = is64 ? u64(ehdr, 32) : u32(ehdr, 28);
    const phentsize = u16(ehdr, is64 ? 54 : 42);
    const phnum = u16(ehdr, is64 ? 56 : 44);
    const minEntSize = is64 ? 56 : 32;
    const phTableSize = phnum * phentsize;
    if (phoff <= 0 || phnum === 0 || phentsize < minEntSize || phTableSize > 65536) return null;

    const phdrs = readExact(fd, phoff, phTableSize);
    if (phdrs.length < phTableSize) return null;

    for (let i = 0; i < phnum; i++) {
      const base = i * phentsize;
      if (u32(phdrs, base) !== PT_INTERP) continue;
      const interpOffset = is64 ? u64(phdrs, base + 8) : u32(phdrs, base + 4);
      const interpSize = is64 ? u64(phdrs, base + 32) : u32(phdrs, base + 16);
      if (interpOffset < 0 || interpSize <= 0 || interpSize > 4096) return null;
      const raw = readExact(fd, interpOffset, interpSize);
      const nul = raw.indexOf(0);
      return raw.subarray(0, nul === -1 ? raw.length : nul).toString('utf8');
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/** @param {string | null} interp @returns {'gnu' | 'musl' | null} */
function classifyElfInterp(interp) {
  if (!interp) return null;
  const lower = interp.toLowerCase();
  const base = lower.slice(lower.lastIndexOf('/') + 1);
  if (base.startsWith('ld-musl') || base.includes('musl')) return 'musl';
  if (base.startsWith('ld-linux') || lower.includes('glibc')) return 'gnu';
  return null;
}

/**
 * Detect Linux libc family ('gnu' or 'musl') using local-only inspection.
 * Avoids process.report.getReport(), which performs synchronous reverse-DNS
 * lookups on open sockets and can stall startup for 10s+ on Linux hosts.
 * @param {{
 *   execPath?: string,
 *   mapsPath?: string,
 *   lddPaths?: readonly string[],
 *   libDirs?: readonly string[]
 * }} [options]
 * @returns {'gnu' | 'musl'}
 */
function detectLinuxLibc({
  execPath = process.execPath,
  mapsPath = '/proc/self/maps',
  lddPaths = ['/usr/bin/ldd', '/bin/ldd'],
  libDirs = ['/lib', '/lib64']
} = {}) {
  const fromElf = classifyElfInterp(readElfInterp(execPath));
  if (fromElf) return fromElf;

  // Statically-linked Node binaries omit PT_INTERP; inspect mapped libraries.
  try {
    const maps = fs.readFileSync(mapsPath, 'utf8');
    if (maps.includes('ld-musl-') || maps.includes('libc.musl-')) return 'musl';
    if (maps.includes('ld-linux-') || maps.includes('/libc.so.6') || /\/libc-2\.\d+\.so\b/.test(maps)) return 'gnu';
  } catch { /* non-Linux or restricted procfs */ }

  // Inspect ldd directly without spawning a subprocess.
  for (const lddPath of lddPaths) {
    try {
      const ldd = fs.readFileSync(lddPath, 'utf8');
      if (ldd.includes('GNU C Library') || ldd.includes('GLIBC')) return 'gnu';
      if (ldd.includes('musl')) return 'musl';
    } catch { /* musl or NixOS images can omit ldd */ }
  }

  // Last local fallback: check standard dynamic loader filenames.
  let sawGnu = false;
  for (const dir of libDirs) {
    try {
      for (const entry of fs.readdirSync(dir)) {
        if (entry.startsWith('ld-musl-')) return 'musl';
        if (entry.startsWith('ld-linux-')) sawGnu = true;
      }
    } catch { /* directory may not exist */ }
  }
  if (sawGnu) return 'gnu';

  return 'musl';
}

/** @type {'gnu' | 'musl' | undefined} */
let cachedLinuxLibc;

function linuxLibc() {
  return (cachedLinuxLibc ??= detectLinuxLibc());
}

/**
 * @param {{platform?: string, arch?: string, env?: NodeJS.ProcessEnv, libc?: () => string}} [options]
 */
function selectTarget({ platform = process.platform, arch = process.arch, env = process.env, libc = linuxLibc } = {}) {
  let target = platform + '-' + arch;
  if (platform === 'linux') {
    // Termux may report Linux, but neither Linux ABI runs on Android.
    if (env.ANDROID_ROOT === '/system' || env.PREFIX?.startsWith('/data/data/com.termux/')) {
      throw new Error('Unsupported engine platform: Android');
    }
    const family = libc();
    if (family !== 'musl' && family !== 'gnu') throw new Error('Unsupported libc: ' + family);
    if (family === 'musl') target += '-musl';
  }
  if (!TARGETS.includes(target)) throw new Error('Unsupported engine target: ' + target);
  return target;
}

function buildMatrix() {
  return { include: Object.entries(recipe.targets).map(([target, config]) => ({
    ...config, target, asset: assetName(target),
    binary: recipe.binary + (target.startsWith('win32-') ? '.exe' : '')
  })) };
}

if (require.main === module) console.log(JSON.stringify(buildMatrix()));
module.exports = { TARGETS, assetName, buildMatrix, detectLinuxLibc, linuxLibc, readElfInterp, selectTarget };
