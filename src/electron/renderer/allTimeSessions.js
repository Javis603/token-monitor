// @ts-check
'use strict';

// The all-time session list is pulled rather than pushed: main composes it only
// when asked, for the snapshot the renderer names, and every stats push arrives
// without it. The last list pulled stays attached to newer stats from the same
// source until a fresh one lands, so the TOTAL session and project lists never
// drop back to the model list between a push and its pull.
(function exposeAllTimeSessions(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) Object.assign(root, { TokenMonitorAllTimeSessions: api });
})(typeof window !== 'undefined' ? window : null, function createAllTimeSessionsApi() {
  /**
   * @typedef {{ id: number, source: number | string }} Snapshot
   * @typedef {{ snapshot?: Snapshot, periods?: { allTime?: object } }} Stats
   * @typedef {Record<string, object>} Sessions
   */
  /** @param {Stats | null} stats @param {Sessions | null} sessions */
  function withAllTimeSessions(stats, sessions) {
    const allTime = stats?.periods?.allTime;
    if (!sessions || !allTime || typeof allTime !== 'object') return stats;
    return { ...stats, periods: { ...stats.periods, allTime: { ...allTime, sessions } } };
  }

  /** @param {Snapshot | null | undefined} a @param {Snapshot | null | undefined} b */
  function sameSource(a, b) {
    return !!a && a.source === b?.source;
  }

  // One pull at a time, always for the snapshot the renderer holds when it
  // starts (`currentSnapshot()`, main's `{ id, source }` stamp). Stats that
  // arrive during a pull mark the list stale, and the pull that follows reads
  // them; stats that arrive while nothing shows the list only mark it, so a
  // hidden view costs main nothing. A list never crosses a source change: it is
  // neither attached to stats from another Hub or mode, nor kept when it lands
  // after a switch. A failed pull can retry on a later request without
  // retrying itself in a loop.
  /**
   * @param {object} options
   * @param {(id: number) => Promise<Sessions | null>} options.fetchSessions
   * @param {() => Snapshot | null | undefined} options.currentSnapshot
   * @param {() => boolean} options.needed
   * @param {() => void} options.onLoaded
   * @param {(error: unknown) => void} [options.onError]
   * @param {() => void} [options.onUnavailable]
   * @param {(sessions: Sessions) => Sessions} [options.projectSessions]
   * @param {() => unknown} [options.projectionKey]
   */
  function createAllTimeSessionsLoader({ fetchSessions, currentSnapshot, needed, onLoaded, onError, onUnavailable, projectSessions = (sessions) => sessions, projectionKey = () => undefined }) {
    if (typeof fetchSessions !== 'function') throw new TypeError('fetchSessions must be a function');
    if (typeof currentSnapshot !== 'function') throw new TypeError('currentSnapshot must be a function');
    if (typeof needed !== 'function') throw new TypeError('needed must be a function');
    if (typeof onLoaded !== 'function') throw new TypeError('onLoaded must be a function');
    /** @type {{ snapshot: Snapshot, sessions: Sessions } | null} */
    let pulled = null;
    let stale = true;
    let pending = false;
    /** @type {{ input: Sessions, key: unknown, sessions: Sessions } | null} */
    let projected = null;

    /** @param {Stats | null} stats */
    function attach(stats) {
      if (!pulled || !sameSource(pulled.snapshot, stats?.snapshot)) return stats;
      const key = projectionKey();
      // Project only the pulled map, once per map and policy. Main already
      // applies the policy to pushed stats; late pulls need their own guard.
      if (projected?.input !== pulled.sessions || projected.key !== key) {
        projected = { input: pulled.sessions, key, sessions: projectSessions(pulled.sessions) };
      }
      return withAllTimeSessions(stats, projected.sessions);
    }

    function invalidate() {
      stale = true;
    }

    function loaded() {
      return !!pulled && sameSource(pulled.snapshot, currentSnapshot());
    }

    function current() {
      const snapshot = currentSnapshot();
      return !!pulled && !!snapshot && sameSource(pulled.snapshot, snapshot) && pulled.snapshot.id === snapshot.id;
    }

    function ensure() {
      const snapshot = currentSnapshot();
      if (pulled && snapshot && !sameSource(pulled.snapshot, snapshot)) {
        pulled = null;
        projected = null;
        stale = true;
      }
      if (pending || !snapshot) return;
      if (!needed()) {
        // Leaving the view allows a failed first pull to retry on return.
        if (!pulled) stale = true;
        return;
      }
      if (!stale) return;
      stale = false;
      pending = true;
      let failed = false;
      Promise.resolve()
        .then(() => fetchSessions(snapshot.id))
        .then((sessions) => {
          if (!sessions || typeof sessions !== 'object') { failed = true; return; }
          if (!sameSource(snapshot, currentSnapshot())) return;
          pulled = { snapshot, sessions };
          onLoaded();
        }, (error) => {
          failed = true;
          if (typeof onError === 'function') onError(error);
        })
        .finally(() => {
          pending = false;
          if (failed && !stale) {
            // A first-load fallback requests a repaint. Wait for invalidation
            // before retrying so that repaint cannot start another failed pull.
            if (!loaded() && onUnavailable) onUnavailable();
            else stale = true;
          } else ensure();
        });
    }

    return { attach, ensure, invalidate, loaded, current, loading: () => pending && !loaded() };
  }

  return {
    createAllTimeSessionsLoader,
    withAllTimeSessions
  };
});
