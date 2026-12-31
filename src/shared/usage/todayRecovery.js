// @ts-check
'use strict';

const { clampTimerDelayMs } = require('../selfSyncThrottle');

const MAX_BUDGET_MS = 10 * 60_000;
const RETRY_DELAY_MS = 10 * 60_000;

/**
 * @typedef {{ client: string, lastSuccessAt: string | null, consecutiveTimeouts: number, catchingUp: boolean }} StaleSource
 * @typedef {{ consecutiveTimeouts: number, lastTimeoutAt: number, scheduled: boolean, retryAt: number }} Failure
 * @param {object} options
 * @param {number} [options.commandTimeoutMs]
 * @param {(sources: StaleSource[]) => void} [options.onStaleSources]
 * @param {(message: string) => void} options.log
 * @param {(client: string, budget: number, signal: AbortSignal) => Promise<unknown>} options.scan
 * @param {(client: string, report: unknown, signal: AbortSignal) => Promise<unknown>} options.publish
 */
function createTodayRecovery({ commandTimeoutMs, onStaleSources, log, scan, publish }) {
  const base = clampTimerDelayMs(commandTimeoutMs, 120_000);
  const budget = Math.max(base, Math.min(base * 3, MAX_BUDGET_MS));
  /** @type {Map<string, string>} */
  const successes = new Map();
  /** @type {Map<string, Failure>} */
  const failures = new Map();
  /** @type {{client: string, controller: AbortController, scan: Promise<unknown>} | null} */
  let active = null;

  function staleSources() {
    return Array.from(failures, ([client, failure]) => ({
      client, lastSuccessAt: successes.get(client) ?? null,
      consecutiveTimeouts: failure.consecutiveTimeouts,
      catchingUp: active?.client === client && !active.controller.signal.aborted
    }));
  }

  function notify() {
    try { onStaleSources?.(staleSources()); } catch (_) { /* Status never gates accounting. */ }
  }

  /** @param {string} client */
  function timeout(client) {
    const previous = failures.get(client);
    const consecutiveTimeouts = (previous?.consecutiveTimeouts ?? 0) + 1;
    failures.set(client, { consecutiveTimeouts, lastTimeoutAt: Date.now(), scheduled: consecutiveTimeouts >= 2, retryAt: 0 });
    notify();
  }

  /** @param {Iterable<string>} clients @param {string} capturedAt */
  function success(clients, capturedAt) {
    let changed = false;
    for (const client of clients) {
      successes.set(client, capturedAt);
      if (failures.delete(client)) changed = true;
    }
    if (changed) notify();
  }

  /** @param {string} client */
  function blocked(client) {
    const failure = failures.get(client);
    return failure && (failure.scheduled || active?.client === client || Date.now() < failure.retryAt);
  }

  // A single background child across all sources. Only the raw scan runs
  // outside the tick queue. Publication always uses the current anchor.
  async function start() {
    if (active) return;
    const next = [...failures].find(([, failure]) => failure.scheduled);
    if (!next) return;
    const [client, failure] = next;
    failure.scheduled = false;
    const controller = new AbortController();
    const { signal } = controller;
    const pending = scan(client, budget, signal);
    active = { client, controller, scan: pending };
    notify();
    try {
      const report = await pending;
      if (!signal.aborted) await publish(client, report, signal);
    } catch (error) {
      if (!signal.aborted) {
        if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ETIMEDOUT') {
          failure.consecutiveTimeouts++;
          failure.lastTimeoutAt = Date.now();
        }
        log(`Today catch-up failed for ${client}: ${error}`);
      }
    } finally {
      active = null;
      if (failures.has(client)) {
        failure.retryAt = signal.aborted ? 0 : Date.now() + RETRY_DELAY_MS;
        notify();
      }
      if (!signal.aborted) void start();
    }
  }

  // Full scans supersede the job. Wait only for the child to close, never
  // for publication that may itself be waiting on the current tick.
  function cancel() {
    for (const failure of failures.values()) failure.scheduled = false;
    if (!active) return;
    active.controller.abort();
    return active.scan.catch(() => {});
  }

  return { timeout, success, blocked, staleSources, start, cancel };
}

module.exports = { createTodayRecovery };
