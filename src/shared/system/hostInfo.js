// @ts-check
'use strict';

const { execFile } = require('node:child_process');
const os = require('node:os');
const { promisify } = require('node:util');
const osVersion = require('../osVersion');

const execFileAsync = promisify(execFile);

/** @type {import('../osVersion').ReleaseCommand} */
const runReleaseCommand = (file, args, options) =>
  execFileAsync(file, args, { ...options, encoding: 'utf8' });

/** @param {unknown} value @param {number} max */
function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\r\n]+/g, ' ').trim().slice(0, max).trim();
}

/**
 * Lightweight, privacy-safe hardware summary for `/api/system` sharing and Fleet display.
 * Never runs synchronous subprocesses on the caller's thread and never wakes sleeping GPUs.
 * @param {{ gpu?: () => string | undefined, system?: () => string | undefined }} [options]
 */
function createHostInfo(options = {}) {
  /** @type {{ arch?: string, cpu?: string, threads?: number } | undefined} */
  let staticInfo;
  /** @type {string | undefined} */
  let resolvedSystem;
  let systemRetry = true;
  let resolvingOs = false;

  function resolveSystemAsync() {
    if (!systemRetry || resolvingOs) return;
    if (process.platform === 'darwin') {
      try {
        const version = typeof process.getSystemVersion === 'function'
          ? osVersion.normalizeOsVersion(process.getSystemVersion()) : '';
        if (version) {
          resolvedSystem = cleanText('macOS ' + version, 120);
          systemRetry = false;
          return;
        }
      } catch {}
    }
    resolvingOs = true;
    /** @type {Promise<{ text: string, retry: boolean }>} */
    const read = process.platform === 'win32'
      ? osVersion.readWindowsOsInfo(runReleaseCommand)
        .then(info => ({ text: [info.name, info.version].filter(Boolean).join(' '), retry: Boolean(info.retry) }))
      : process.platform === 'linux'
        ? osVersion.readLinuxOsInfo()
          .then(info => ({ text: [info.name, info.version].filter(Boolean).join(' '), retry: Boolean(info.retry) }))
        : process.platform === 'darwin'
          ? runReleaseCommand('/usr/bin/sw_vers', ['-productVersion'], { timeout: 1000 })
            .then(({ stdout }) => ({ text: 'macOS ' + osVersion.normalizeOsVersion(stdout), retry: false }))
          : Promise.resolve({ text: [process.platform, os.release()].filter(Boolean).join(' '), retry: false });
    void read.then(
      result => {
        resolvedSystem = cleanText(result.text, 120);
        systemRetry = result.retry;
      },
      () => {
        resolvedSystem = cleanText(os.type() + ' ' + os.release(), 120);
        systemRetry = true;
      }
    ).finally(() => { resolvingOs = false; });
  }

  function base() {
    if (staticInfo) return staticInfo;
    const cpus = os.cpus();
    const cpu = cleanText(cpus[0]?.model, 120);
    const threads = cpus.length >= 1 && cpus.length <= 4096 ? cpus.length : undefined;
    const arch = cleanText(typeof os.machine === 'function' ? os.machine() : process.arch, 32);
    staticInfo = {
      ...(arch ? { arch } : {}),
      ...(cpu ? { cpu } : {}),
      ...(threads ? { threads } : {})
    };
    return staticInfo;
  }

  return () => {
    const providedSystem = cleanText(options.system?.(), 120);
    if (!providedSystem) resolveSystemAsync();
    const system = providedSystem || resolvedSystem || '';
    const gpu = cleanText(options.gpu?.(), 120);
    const uptime = Math.floor(os.uptime());
    return {
      ...(system ? { system } : {}),
      ...base(),
      ...(gpu ? { gpu } : {}),
      ...(Number.isFinite(uptime) && uptime >= 0 ? { uptime } : {})
    };
  };
}

module.exports = { createHostInfo };
