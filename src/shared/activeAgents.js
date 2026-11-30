'use strict';

// Who is working right now: the agents whose sessions are running, read with
// the Sessions list's own running state (sessionLive.sessionActivityState).
// Shared by the liveRate plugin resource (main process) and the Activity card
// (renderer) so the speedometer and the card can never disagree.
(function exposeActiveAgents(root, factory) {
  const sessionLive = typeof module === 'object' && module.exports
    ? require('./sessionLive') : root.TokenMonitorSessionLive;
  const api = factory(sessionLive);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TokenMonitorActiveAgents = api;
})(typeof window !== 'undefined' ? window : null, function createActiveAgentsApi(sessionLive) {
  const { isGrokBotSession, nextSessionStatusChangeAt, sessionActivityState, sessionWithActivity } = sessionLive;

  // The model a session is working with: its latest model, else the one that
  // carried the most tokens.
  function sessionModel(session) {
    const latest = typeof session?.latestModel === 'string' ? session.latestModel.trim() : '';
    if (latest) return latest;
    let best = null, bestTokens = -1;
    for (const [model, tokens] of Object.entries(session?.models || {})) {
      const value = Number(tokens);
      if (Number.isFinite(value) && value > bestTokens) { best = model; bestTokens = value; }
    }
    return best;
  }

  // Agents working right now across the given `{ id, period }` entries (the
  // periods the live rate reads). Sessions that overlap run in parallel, so each
  // one counts. "Working" is the Sessions list's own running state: its
  // transcript moved within the running window with no turn-end after it, or
  // its client's live observation says running. Ended, waiting and idle
  // sessions do not count. `changeAt` is when that reading next changes.
  function activeAgentSummary(entries, now = Date.now(), options = {}) {
    const max = Number.isFinite(options.max) ? options.max : 64;
    const agents = [];
    const sessions = [];
    for (const { id, period } of entries || []) {
      for (const key of Object.keys(period?.sessions || {})) {
        const session = sessionWithActivity(period, key, undefined, now);
        if (!session || typeof session !== 'object') continue;
        sessions.push(session);
        if (sessionActivityState(session, now) !== 'running') continue;
        agents.push({ key: `${id}|${key}`, client: String(session.client || 'unknown'), model: sessionModel(session),
          grokBot: isGrokBotSession(session, key) });
      }
    }
    agents.sort((a, b) => a.client.localeCompare(b.client) || String(a.model).localeCompare(String(b.model)) || a.key.localeCompare(b.key));
    const changeAt = nextSessionStatusChangeAt(sessions, now) || null;
    return { count: agents.length, agents: agents.slice(0, max).map(({ key, ...agent }) => agent), changeAt };
  }

  // One mark per model vendor among the agents, most agents first. `vendorFor`
  // maps a model id to a vendor id with a mark (or null); an agent whose model
  // has none falls back to its tool's mark.
  function activeAgentMarks(agents, vendorFor, hasMark = () => true) {
    const groups = new Map();
    for (const agent of agents || []) {
      const vendor = agent?.model ? vendorFor(agent.model) : null;
      const id = vendor && hasMark(vendor) ? vendor
        : agent?.grokBot && hasMark('grok') ? 'grok'
          : agent?.client && hasMark(agent.client) ? agent.client : 'thirdparty';
      const group = groups.get(id) || { id, count: 0, models: [] };
      group.count += 1;
      if (agent?.model && !group.models.includes(agent.model)) group.models.push(agent.model);
      groups.set(id, group);
    }
    return [...groups.values()].sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));
  }

  return { activeAgentMarks, activeAgentSummary, sessionModel };
});
