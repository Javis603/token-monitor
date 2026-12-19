type Host = {
  currentHubIdentity: () => string;
  subscriptionsAreShared: () => boolean;
  subscriptionsDocumentFor: (hub: string) => { updatedAt?: string } | null;
  refreshSharedSubscriptionsNow: () => Promise<boolean>;
  pushSettingsToRenderer: () => void;
  now?: () => number;
};

type Notices = { previous?: string; latest: string };
type Tail = { done: Promise<void>; notices?: Notices };
const RETRY_MS = 60_000;

// Reads and writes must start in order on a given hub. Capture the identity
// when enqueuing so switching hubs neither retargets work nor blocks the new
// hub. The caller still owns the editor's base version and all conflict checks.
export function createSubscriptionOperations(host: Host) {
  const tails = new Map<string, Tail>();
  let lastAttempt: { hub: string; revision: string; at: number } | undefined;

  function enqueue<T>(hub: string, run: (hub: string) => T, notices?: Notices) {
    const previous = tails.get(hub)?.done ?? Promise.resolve();
    const result = previous.then(() => {
      // A frame arriving during a read may describe an edit made after the
      // server took its snapshot. It needs a separate turn.
      tail.notices = undefined;
      return run(hub);
    });
    // Propagate failures to the caller, but keep later operations runnable.
    const tail: Tail = { done: result.then(() => {}, () => {}), notices };
    tails.set(hub, tail);
    tail.done.then(() => { if (tails.get(hub) === tail) tails.delete(hub); });
    return result;
  }

  function queueSubscriptionOp<T>(run: (hub: string) => T) {
    return enqueue(host.currentHubIdentity(), run);
  }

  function version(hub: string) {
    return host.subscriptionsDocumentFor(hub)?.updatedAt || '';
  }

  function maybeAdoptSharedSubscriptionRevision(stats: { subscriptionsUpdatedAt?: unknown } | null | undefined) {
    const revision = stats?.subscriptionsUpdatedAt;
    if (typeof revision !== 'string' || !host.subscriptionsAreShared()) return;
    const hub = host.currentHubIdentity();
    if (revision === version(hub)) return;

    // Only another stats frame can trigger a retry. A different stamp or
    // hub bypasses this limit immediately.
    const at = host.now?.() ?? Date.now();
    if (lastAttempt?.hub === hub && lastAttempt.revision === revision && at - lastAttempt.at < RETRY_MS) return;
    lastAttempt = { hub, revision, at };

    // GET returns the whole list. Only combine adjacent notices still
    // waiting behind the same operation. A save or explicit read starts a
    // new tail, so no notice can move across it.
    const waiting = tails.get(hub)?.notices;
    if (waiting) {
      if (waiting.latest !== revision) {
        waiting.previous = waiting.latest;
        waiting.latest = revision;
      }
      return;
    }

    const notices: Notices = { latest: revision };
    void enqueue(hub, async () => {
      // Keep one earlier distinct stamp so a failed or stale first read
      // still gets a chance to catch up. Stamps are opaque, never sorted.
      for (const stamp of [notices.previous, notices.latest]) {
        if (hub !== host.currentHubIdentity()) return;
        if (stamp === undefined || stamp === version(hub)) continue;
        // A queued write may already have cached the broadcast version.
        // Read directly here: queuing a refresh would wait on this operation.
        const changed = await host.refreshSharedSubscriptionsNow().catch(() => false);
        if (changed && hub === host.currentHubIdentity()) host.pushSettingsToRenderer();
      }
    }, notices).catch(() => {});
  }

  return { queueSubscriptionOp, maybeAdoptSharedSubscriptionRevision };
}
