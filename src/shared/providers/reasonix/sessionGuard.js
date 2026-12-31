'use strict';

// Reasonix native sessions are a renderer-only view. Any Reasonix-shaped entry
// that arrives through the ordinary period.sessions channel is untrusted and
// must be dropped, including legacy stats-path IDs that can contain local paths.
(function exposeReasonixSessionGuard(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TokenMonitorReasonixSessionGuard = api;
})(typeof window !== 'undefined' ? window : null, function createReasonixSessionGuard() {
  const REASONIX_CLIENT = 'reasonix';
  const REASONIX_STATS_CLIENT = 'reasonix-stats';
  const REASONIX_NAMESPACE = 'reasonix:';
  const REASONIX_STATS_NAMESPACE = 'reasonix-stats:';
  const REASONIX_RE = /reasonix/i;

  function normalized(value) {
    return String(value || '').trim().toLowerCase();
  }

  function maybeReasonix(value, minLength) {
    if (typeof value === 'string') return value.length >= minLength && REASONIX_RE.test(value);
    return value != null && value !== '' && REASONIX_RE.test(String(value));
  }

  function isReasonixSyntheticSession(session, key = '') {
    const rawClient = session?.client;
    if (maybeReasonix(rawClient, REASONIX_CLIENT.length)) {
      const client = normalized(rawClient);
      if (client === REASONIX_CLIENT || client === REASONIX_STATS_CLIENT) return true;
    }
    const rawId = session?.sessionId || session?.session_id;
    if (maybeReasonix(rawId, REASONIX_NAMESPACE.length)) {
      const sessionId = normalized(rawId);
      if (sessionId.startsWith(REASONIX_STATS_NAMESPACE) || sessionId.startsWith(REASONIX_NAMESPACE)) return true;
    }
    if (key && maybeReasonix(key, REASONIX_NAMESPACE.length)) {
      const sessionKey = normalized(key);
      if (sessionKey.startsWith(REASONIX_NAMESPACE) || sessionKey.includes(REASONIX_STATS_NAMESPACE)) return true;
    }
    return false;
  }

  function filterReasonixSyntheticSessions(sessions) {
    if (!sessions || typeof sessions !== 'object') return sessions;
    const keys = Object.keys(sessions);
    if (!keys.some(key => isReasonixSyntheticSession(sessions[key], key))) return sessions;
    const filtered = {};
    for (const key of keys) {
      const session = sessions[key];
      if (isReasonixSyntheticSession(session, key)) continue;
      filtered[key] = session;
    }
    return filtered;
  }

  return {
    filterReasonixSyntheticSessions,
    isReasonixSyntheticSession
  };
});
