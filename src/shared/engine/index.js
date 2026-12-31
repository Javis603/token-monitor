// @ts-check
'use strict';

/**
 * The collector owns calendars, anchors, partitioning, scheduling and retries
 * across scans. The engine returns raw reports. A null windowed report asks
 * the collector for its serial compatibility path.
 * @typedef {{ name: string, since?: string, until?: string }} Window
 * @typedef {{ customScanPaths?: unknown, antigravityAcpPaths?: string[], homeDir?: string,
 *   env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform }} Paths
 * @typedef {Paths & import('../tokscaleProcess').TerminationOptions & {
 *   clients: string, commandTimeoutMs: number, signal?: AbortSignal, offline?: boolean,
 *   cursorLifecycleHeld?: boolean, offlinePricing?: boolean, timeZone?: string
 * }} Request
 * @typedef {Request & {flags?: string[], windows?: Window[], liveScan?: boolean, workspaces?: boolean}} Scan
 * @typedef {Request & {day?: string}} Graph
 * @typedef {{ capabilities(): Promise<Set<string> | null>,
 *   scan(input: Scan): Promise<unknown>, graph(input: Graph): Promise<unknown>,
 *   pricing(modelId: string, timeoutMs?: number): Promise<unknown>,
 *   invalidate(): void, close(): void }} CollectionEngine
 */

const { createCliAdapter } = require('./cliAdapter');

/** @returns {CollectionEngine} */
function createCollectionEngine() {
  return createCliAdapter();
}

module.exports = { createCollectionEngine };
