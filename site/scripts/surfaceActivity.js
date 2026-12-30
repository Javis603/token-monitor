// @ts-check

/**
 * The still preview and the live renderer use the same widget, session labels
 * and quotas. Only the live menu composer needs the full stats object.
 * @typedef {{client: string, totalTokens: number}} Session
 * @typedef {{clients: Record<string, number>, sessions: Record<string, Session>, totalTokens: number, costUsd: number}} Today
 * @typedef {{tools: {id: string, displayName: string}[], models: {displayName: string, vendor?: string}[]}} WidgetPeriod
 */

/**
 * @param {{periods: {today: Today}, limits: {providers: {provider: string, windows: object[]}[]}}} stats
 * @param {{periods: Record<string, WidgetPeriod>}} snapshot
 * @param {(model: string) => string | undefined} modelVendorFor
 */
export function surfaceActivity(stats, snapshot, modelVendorFor) {
  const today = stats.periods.today;
  const top = Object.keys(today.clients).sort((a, b) => today.clients[b] - today.clients[a])[0];
  const quota = stats.limits.providers.find(account => account.provider === "claude");
  const sessions = Object.values(today.sessions || {}).sort((a, b) => b.totalTokens - a.totalTokens)
    .map(entry => ({ ...entry, toolLabel: snapshot.periods.day.tools.find(tool => tool.id === entry.client)?.displayName || entry.client }));
  for (const period of Object.values(snapshot.periods)) {
    for (const model of period.models) model.vendor = modelVendorFor(model.displayName) || "token-monitor";
  }
  return {
    top, topName: snapshot.periods.day.tools[0]?.displayName || top, sessions, snapshot,
    tokens: today.totalTokens, cost: today.costUsd, windows: quota?.windows || []
  };
}
