// @ts-check
'use strict';

// Only pure observation policies belong in the Hub/Worker closure. Never import
// a provider's collector or account declaration here.
/** @typedef {{windowRank?: (window: any, order: string[]) => number,
 * aggregateKey?: (row: any, key: string, configured: boolean) => string,
 * collapseKey?: (row: any, key: string) => string,
 * freshnessKey?: (row: any) => string, snapshotRank?: (count: number) => number,
 * preserveAccount?: boolean, isPlaceholder?: (row: any) => boolean,
 * preserveStaleAccount?: (row: any) => boolean,
 * projectReadingAt?: (row: any, now: number) => any,
 * windowExpiry?: (window: any) => number,
 * resetBoundaryKind?: (window: any) => string | null,
 * withAccountPlan?: (winner: any, candidates: any[]) => any,
 * canApplyPlanLabel?: (row: any, aggregate: boolean) => boolean,
 * carryObservation?: (winner: any, loser: any, normalizeAliases: (values: unknown, key: string) => string[]) => any,
 * suppressCandidates?: (rows: any[], multiAccount: boolean, configured: (row: any) => boolean) => any[]}} ProviderPolicy */
/** @type {Readonly<Record<string, ProviderPolicy>>} */
const providerPolicies = Object.freeze({
  alibaba: require('../providers/alibaba/corePolicy'),
  antigravity: require('../providers/antigravity/corePolicy'),
  codex: require('../providers/codex/corePolicy'),
  copilot: require('../providers/copilot/corePolicy'),
  cursor: require('../providers/cursor/corePolicy'),
  minimax: require('../providers/minimax/corePolicy'),
  muse: require('../providers/muse/corePolicy'),
  opencode: require('../providers/opencode/corePolicy'),
  opendesign: require('../providers/opendesign/corePolicy'),
  qoder: require('../providers/qoder/corePolicy'),
  workbuddy: require('../providers/workbuddy/corePolicy'),
  zai: require('../providers/zai/corePolicy')
});
module.exports = { providerPolicies };
