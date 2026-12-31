// @ts-check
'use strict';

const fs = require('node:fs');
const recipe = require('../../engine/build-recipe.json');

const TARGETS = Object.freeze(Object.keys(recipe.targets));

/** @param {string} target */
function assetName(target) {
  if (!TARGETS.includes(target)) throw new Error('Unsupported engine target: ' + target);
  return recipe.binary + '-' + target + (target.startsWith('win32-') ? '.exe' : '');
}

function linuxLibc() {
  const report = /** @type {{header?: {glibcVersionRuntime?: string}}} */ (process.report.getReport());
  if (report.header?.glibcVersionRuntime) return 'gnu';
  // A statically linked Node may omit the glibc version.
  try {
    if (fs.readFileSync('/usr/bin/ldd', 'utf8').includes('GNU C Library')) return 'gnu';
  } catch { /* musl images can omit ldd */ }
  return 'musl';
}

/**
 * Termux can report linux even when its ABI is Android.
 * @param {{platform?: string, arch?: string, env?: NodeJS.ProcessEnv, libc?: () => string}} [options]
 */
function selectTarget({ platform = process.platform, arch = process.arch, env = process.env, libc = linuxLibc } = {}) {
  const android = platform === 'android' || (platform === 'linux' &&
    (env.ANDROID_ROOT === '/system' || env.PREFIX?.startsWith('/data/data/com.termux/')));
  let target = (android ? 'android' : platform) + '-' + arch;
  if (!android && platform === 'linux') {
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
module.exports = { TARGETS, assetName, buildMatrix, selectTarget };
