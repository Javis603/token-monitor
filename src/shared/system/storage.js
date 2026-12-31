// @ts-check
'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');

/** @typedef {{total:number, free:number}} Storage */
/** @type {Storage|null} */
let latest = null;
let pending = false;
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

// A network-mounted home directory must not hold up live counters or Hub PUTs.
function current() {
  if (!pending && performance.now() >= nextRead) {
    pending = true;
    void measure().then(value => {
      latest = value;
      nextRead = performance.now()+30000;
      pending = false;
    });
  }
  return latest;
}

// The Dock can sleep until expiry when capacity is its only metric.
function poll() {
  return {storage:current(), refreshAfterMs:Math.max(0,Math.ceil(nextRead-performance.now()))};
}

module.exports = { current, poll };
