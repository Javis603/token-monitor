// @ts-check
'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');

/** @typedef {{total:number, free:number}} Storage */
/** @type {Storage|null} */
let latest = null;
/** @type {Promise<Storage|null>|undefined} */
let pending;
let nextRead = -Infinity;

async function measure() {
  try {
    const { blocks, bavail, bsize } = await fs.statfs(os.homedir());
    const total=blocks*bsize, free=bavail*bsize;
    if (Number.isSafeInteger(total) && total>0 && Number.isSafeInteger(free) && free>=0 && free<=total) {
      return {total,free};
    }
  } catch { /* The home volume may be unavailable. */ }
  return null;
}

// Device details, Fleet and the publisher share one on-demand filesystem read.
function read() {
  if (pending) return pending;
  if (performance.now() < nextRead) return Promise.resolve(latest);
  pending = measure().then(value => {
    latest = value;
    nextRead = performance.now()+60000;
    pending = undefined;
    return value;
  });
  return pending;
}

// A network-mounted home directory must not hold up live counters or Hub PUTs.
function current() {
  if (performance.now() >= nextRead) void read();
  return latest;
}

module.exports = { read, current };
