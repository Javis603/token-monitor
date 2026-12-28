// @ts-check
'use strict';

// The all-time session list is pulled rather than pushed: main composes it only
// when asked, for the snapshot the renderer names, and every stats push arrives
// without it. An active view keeps its same-source list through refreshes.
// After leaving, keep it for a quick return only until the snapshot changes.
(function exposeAllTimeSessions(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) Object.assign(root, { TokenMonitorAllTimeSessions: api });
})(typeof window !== 'undefined' ? window : null, function createAllTimeSessionsApi() {
  /**
   * @typedef {{ id: number, source: number | string }} Snapshot
   * @typedef {{ snapshot?: Snapshot, periods?: { allTime?: { sessions?: Sessions } } }} Stats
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
  // them if a view still needs the list. A list never crosses a source change: it is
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
   * @param {() => void} [options.onSettled]
   * @param {(sessions: Sessions) => Sessions} [options.projectSessions]
   * @param {() => unknown} [options.projectionKey]
   */
  function createAllTimeSessionsLoader({ fetchSessions, currentSnapshot, needed, onLoaded, onError, onUnavailable, onSettled, projectSessions = (sessions) => sessions, projectionKey = () => undefined }) {
    if (typeof fetchSessions !== 'function') throw new TypeError('fetchSessions must be a function');
    if (typeof currentSnapshot !== 'function') throw new TypeError('currentSnapshot must be a function');
    if (typeof needed !== 'function') throw new TypeError('needed must be a function');
    if (typeof onLoaded !== 'function') throw new TypeError('onLoaded must be a function');
    /** @type {{ snapshot: Snapshot, sessions: Sessions } | null} */
    let pulled = null;
    let stale = true;
    let pending = false;
    let failed = false;
    /** @type {{ input: Sessions, key: unknown, sessions: Sessions } | null} */
    let projected = null;

    function release() {
      pulled = null;
      projected = null;
      stale = true;
    }

    /** @param {Stats | null} stats */
    function attach(stats) {
      if (!pulled) return stats;
      if (!stats?.snapshot || !sameSource(pulled.snapshot, stats.snapshot)) {
        release();
        return stats;
      }
      if (pulled.snapshot.id !== stats.snapshot.id && !needed()) {
        release();
        // A delta can carry the previous map forward even after the loader drops it.
        const allTime = stats.periods?.allTime;
        if (!allTime?.sessions) return stats;
        const { sessions: _sessions, ...summary } = allTime;
        return { ...stats, periods: { ...stats.periods, allTime: summary } };
      }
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
      failed = false;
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
      if (pulled && snapshot && !sameSource(pulled.snapshot, snapshot)) release();
      if (pending || !snapshot) return;
      if (!needed()) {
        // Leaving the view allows a failed first pull to retry on return.
        if (!pulled) stale = true;
        return;
      }
      if (!stale) return;
      stale = false;
      pending = true;
      failed = false;
      let attemptFailed = false;
      Promise.resolve()
        .then(() => fetchSessions(snapshot.id))
        .then((sessions) => {
          if (!sessions || typeof sessions !== 'object') { attemptFailed = true; return; }
          const current = currentSnapshot();
          if (!sameSource(snapshot, current) || (snapshot.id !== current?.id && !needed())) return;
          pulled = { snapshot, sessions };
          onLoaded();
        }, (error) => {
          attemptFailed = true;
          if (typeof onError === 'function') onError(error);
        })
        .finally(() => {
          pending = false;
          failed = attemptFailed;
          if (attemptFailed && !stale) {
            // A failed pull notifies listeners once; wait for invalidation
            // before retrying so that repaint cannot start another failed pull.
            if (onSettled) onSettled();
            else if (!loaded() && onUnavailable) onUnavailable();
            else stale = true;
          } else {
            ensure();
            if (typeof onSettled === 'function') onSettled();
          }
        });
    }

    return { attach, ensure, invalidate, loaded, current, loading: () => pending && !loaded(), isPending: () => pending, hasFailed: () => failed };
  }

  return {
    createAllTimeSessionsLoader,
    withAllTimeSessions
  };
});
