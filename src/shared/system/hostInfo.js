// @ts-check
'use strict';

const os = require('node:os');
const osVersion = require('../osVersion');

/**
 * Lightweight, privacy-safe hardware summary for `/api/system` sharing and Fleet display.
 * Reads static CPU/OS details once without spawning subprocesses or waking sleeping GPUs.
 * @param {{ gpu?: () => string | undefined }} [options]
 */
function createHostInfo(options = {}) {
  /** @type {{ system?: string, arch?: string, cpu?: string, threads?: number } | undefined} */
  let cached;
  function base() {
    if (cached) return cached;
    const osInfo = osVersion.hostOsInfo();
    const system = [osInfo.name, osInfo.version].filter(Boolean).join(' ').trim();
    const cpus = os.cpus();
    const cpu = cpus[0]?.model?.trim();
    const threads = cpus.length || undefined;
    const arch = typeof os.machine === 'function' ? os.machine() : process.arch;
    cached = {
      ...(system ? { system } : {}),
      ...(arch ? { arch } : {}),
      ...(cpu ? { cpu } : {}),
      ...(threads ? { threads } : {})
    };
    return cached;
  }
  return () => {
    const gpu = options.gpu?.()?.trim();
    const uptime = Math.floor(os.uptime());
    return {
      ...base(),
      ...(gpu ? { gpu } : {}),
      ...(Number.isFinite(uptime) && uptime >= 0 ? { uptime } : {})
    };
  };
}

module.exports = { createHostInfo };
