// @ts-check
'use strict';
const os = require('node:os');

// Whether work on this machine is stalling, not how full it is: high memory
// use is normal on macOS, and a CPU at 100% with nothing waiting is merely
// busy. Levels are 0 (normal), 1 (elevated) and 2 (severe); null is unknown.
//
// Platform signals, read by each source's counters():
// - memoryLevel: the OS's own grade (macOS kern.memorystatus_vm_pressure_level,
//   Windows low-memory resource notification).
// - memorySome, memoryFull, cpuSome: Linux PSI percentages.
// - queue: reads Windows ready threads (System\Processor Queue Length), or
//   undefined when no new reading is due. A read is costly, so it is made only
//   while the CPUs are busy, the only time the queue can count.
/** @typedef {{memoryLevel?:number, memorySome?:number, memoryFull?:number, cpuSome?:number, queue?:()=>number|undefined}} Signals */
/** @typedef {0|1|2} Level */

// A level is left only well below where it was entered, so it does not flicker.
const EXIT_RATIO = 0.4;
// Waiting work counts as CPU overload only while the CPUs are nearly all busy.
const BUSY_IDLE = 10;
// The queue is instantaneous; average it like the one-minute load average.
const QUEUE_WINDOW_MS = 60000;

/** @param {Level} previous @param {number|undefined} value @param {number} elevated @param {number} severe @returns {Level|null} */
function grade(previous, value, elevated, severe) {
  if (value == null || !Number.isFinite(value)) return null;
  const holds = (/** @type {Level} */ level, /** @type {number} */ threshold) => value >= (previous >= level ? threshold*EXIT_RATIO : threshold);
  return holds(2, severe) ? 2 : holds(1, elevated) ? 1 : 0;
}

function createPressure(cpus = os.availableParallelism()) {
  /** @type {Level} */
  let cpu = 0;
  /** @type {Level} */
  let memory = 0;
  let busy = false;
  /** @type {number|undefined} */
  let queue;
  let queueAt = 0;
  /** @param {Signals} signals @param {number|null} cpuPercent */
  return function next(signals, cpuPercent, now = performance.now()) {
    const memoryLevels = [
      signals.memoryLevel === undefined ? null : /** @type {Level} */ (Math.min(2, Math.max(0, signals.memoryLevel))),
      grade(memory, signals.memorySome, 10, Infinity),
      grade(memory, signals.memoryFull, 2, 10)
    ].filter(level => level !== null);
    const ramPressure = memoryLevels.length ? /** @type {Level} */ (Math.max(...memoryLevels)) : null;

    if (cpuPercent != null) busy = 100-cpuPercent < (busy ? BUSY_IDLE/EXIT_RATIO : BUSY_IDLE);
    const read = busy ? signals.queue?.() : undefined;
    if (read !== undefined) {
      // A reading after a long pause replaces the stale average.
      queue = queue === undefined ? read : queue+(read-queue)*(1-Math.exp(-(now-queueAt)/QUEUE_WINDOW_MS));
      queueAt = now;
    }
    // Load counts running and waiting threads, the queue only waiting ones, so
    // the queue's thresholds are the load's less one thread per CPU.
    const waiting = signals.cpuSome !== undefined ? grade(cpu, signals.cpuSome, 25, 60)
      : signals.queue ? (busy ? grade(cpu, (queue ?? NaN)/cpus, 0.5, 2) : 0)
      : process.platform === 'win32' ? null
      : grade(cpu, os.loadavg()[0]/cpus, 1.5, 3);
    const cpuPressure = waiting === null || cpuPercent == null ? null : busy ? waiting : 0;

    cpu = cpuPressure ?? 0;
    memory = ramPressure ?? 0;
    return { cpuPressure, ramPressure };
  };
}

/** @param {string} text @param {'some'|'full'} kind @param {'avg10'|'avg60'} window */
function psiAverage(text, kind, window) {
  const value = new RegExp('^'+kind+' .*\\b'+window+'=(\\d+(?:\\.\\d+)?)', 'm').exec(text)?.[1];
  return value === undefined ? undefined : Number(value);
}

module.exports = { createPressure, grade, psiAverage };
