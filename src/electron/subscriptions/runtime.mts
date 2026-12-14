import subscriptionDisplay from '../../shared/subscriptionDisplay.js';
import currency from '../../shared/currency.js';
import { createSubscriptionEditor, type CloudRuntime, type Document, type RecordWithId } from './editor.mts';
import { createSubscriptionHub, hubDocument, type HubAccess } from './hub.mts';
import { createSubscriptionOperations } from './operations.mts';
import { reconcileSubscriptions } from './reconciliation.mts';

type Notice = { hubUrl: string; records: RecordWithId[] };
type Settings = {
  hubMode: string;
  subscriptions: RecordWithId[];
  subscriptionsCacheHub: string;
  subscriptionsOrphaned: Notice | RecordWithId[];
};

type Host = HubAccess & {
  getSettings(): Settings;
  saveSettings(): boolean;
  cloudRuntime(): (CloudRuntime & { reconcile(reason: string): Promise<unknown> }) | null;
  pushSettingsToRenderer(): void;
  refreshBusinessData(): void;
};

export function createDesktopSubscriptions(host: Host) {
  const { getSettings, cloudRuntime } = host;
  const transport = createSubscriptionHub(host);
  let held: { hub: string; document: Document } | null = null;
  let localRevision = 0;

  function currentHubIdentity() {
    if (getSettings().hubMode === 'icloud') return 'icloud';
    return (host.effectiveHubConfig().url || '').replace(/\/$/, '');
  }

  function subscriptionsAreShared() {
    const mode = getSettings().hubMode;
    return mode === 'client' || mode === 'host' || mode === 'icloud';
  }

  function subscriptionsDocumentFor(hub: string) {
    return held?.hub === hub ? held.document : null;
  }

  function orphanedSubscriptions(): Notice {
    const stored = getSettings().subscriptionsOrphaned;
    if (Array.isArray(stored)) return { hubUrl: '', records: stored };
    return { hubUrl: String(stored?.hubUrl || ''), records: Array.isArray(stored?.records) ? stored.records : [] };
  }

  // Generic settings patches cannot supply subscription data. Preserve
  // the stored list, which can differ from the currently visible list.
  function forPersistence() {
    const settings = getSettings();
    const notice = orphanedSubscriptions();
    return {
      subscriptions: subscriptionDisplay.normalizeSubscriptions(settings.subscriptions, { currencyApi: currency }),
      subscriptionsCacheHub: String(settings.subscriptionsCacheHub || ''),
      subscriptionsOrphaned: {
        hubUrl: notice.hubUrl,
        records: subscriptionDisplay.normalizeSubscriptions(notice.records, { currencyApi: currency })
      }
    };
  }

  function pending(hub = currentHubIdentity()) {
    const notice = orphanedSubscriptions();
    return subscriptionsAreShared() && hub === notice.hubUrl ? notice.records : [];
  }

  function read(hub = currentHubIdentity()) {
    const settings = getSettings();
    if (!subscriptionsAreShared()) return settings.subscriptions || [];
    // A cached document from a different Hub cannot answer this request.
    // An unmarked list is still owned locally until discovery completes.
    const doc = subscriptionsDocumentFor(hub);
    if (doc) return doc.subscriptions;
    return !settings.subscriptionsCacheHub || settings.subscriptionsCacheHub === hub ? settings.subscriptions || [] : [];
  }

  function localVersion() {
    return localRevision ? `local:${localRevision}` : '';
  }

  function snapshot() {
    const hub = currentHubIdentity();
    const doc = subscriptionsDocumentFor(hub);
    const shared = subscriptionsAreShared();
    return {
      hub, subscriptions: read(hub), subscriptionsShared: shared,
      subscriptionsUpdatedAt: shared ? (hub === 'icloud' ? doc?.revisionToken : doc?.updatedAt) || '' : localVersion(),
      subscriptionsOrphaned: pending(hub)
    };
  }

  function cacheSharedSubscriptions(doc: Document, hub: string, missing: RecordWithId[] = []) {
    if (hub !== currentHubIdentity()) return false;
    const settings = getSettings();
    const previous = subscriptionsDocumentFor(hub);
    if (previous && previous.updatedAt === doc.updatedAt && previous.revisionToken === doc.revisionToken
      && settings.subscriptionsCacheHub === hub && !missing.length) return false;

    held = { hub, document: doc };
    // An unwritten Hub answers the online view, but has not confirmed a
    // deletion. Leave this Hub's last disk cache intact for offline startup.
    if (hub !== 'icloud' && !doc.updatedAt && settings.subscriptionsCacheHub === hub) {
      host.refreshBusinessData();
      return true;
    }
    localRevision++;
    const next = {
      subscriptions: doc.subscriptions, subscriptionsCacheHub: hub,
      subscriptionsOrphaned: missing.length ? { hubUrl: hub, records: missing } : settings.subscriptionsOrphaned
    };
    Object.assign(settings, next);
    if (!host.saveSettings()) {
      // The remote commit stands. saveSettings replaces the settings object
      // on failure, so reapply only this Hub's cache and its pending decision.
      Object.assign(getSettings(), next);
      console.log('[sync] subscription state could not be written to disk');
    }
    host.refreshBusinessData();
    return true;
  }

  function clearOrphanedSubscriptions() {
    const previous = getSettings().subscriptionsOrphaned;
    getSettings().subscriptionsOrphaned = { hubUrl: '', records: [] };
    if (host.saveSettings()) return true;
    getSettings().subscriptionsOrphaned = previous;
    return false;
  }

  function saveLocalSubscriptions(list: unknown, version: string) {
    if (localRevision && version !== localVersion()) throw Object.assign(new Error('stale_write'), { code: 'stale_write' });
    const settings = getSettings();
    settings.subscriptions = subscriptionDisplay.normalizeSubscriptions(list, { currencyApi: currency });
    settings.subscriptionsCacheHub = '';
    if (!host.saveSettings()) throw Object.assign(new Error('write_failed'), { code: 'write_failed' });
    localRevision++;
    host.refreshBusinessData();
  }

  async function writeSharedSubscriptionsNow(list: unknown, hub: string, base: string) {
    // Never rebase an edit onto a document that arrived while it was queued.
    if (base !== (subscriptionsDocumentFor(hub)?.updatedAt || '')) {
      throw Object.assign(new Error('stale_write'), { code: 'stale_write' });
    }
    let stored;
    try {
      stored = await transport.write(list, base);
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'stale_write'
        && 'current' in error) {
        const winner = hubDocument(error.current);
        const refreshed = !!winner && cacheSharedSubscriptions(winner, hub);
        throw Object.assign(new Error('stale_write'), { code: 'stale_write', refreshed });
      }
      throw error;
    }
    const refreshed = cacheSharedSubscriptions(stored, hub);
    return { stored, refreshed };
  }

  async function refreshNow(seedFromLocal = false) {
    if (!subscriptionsAreShared()) {
      const had = !!held;
      held = null;
      return had;
    }
    const hub = currentHubIdentity();
    if (held?.hub !== hub) held = null;
    const runtime = hub === 'icloud' ? cloudRuntime() : null;
    if (hub === 'icloud' && !runtime) return false;
    try {
      return await reconcileSubscriptions({
        source: runtime ? { kind: 'icloud', runtime } : { kind: 'hub', ...transport },
        isCurrent: () => currentHubIdentity() === hub && (!runtime || runtime === cloudRuntime()),
        localRecords: () => getSettings().subscriptionsCacheHub ? [] : getSettings().subscriptions || [],
        seedFromLocal,
        commit: (document, missing) => cacheSharedSubscriptions(document, hub, missing)
      });
    } catch (error) {
      if (runtime) throw error;
      console.log('[sync] subscriptions unavailable:', error instanceof Error ? error.message : 'request failed');
      return false;
    }
  }

  const { queueSubscriptionOp, maybeAdoptSharedSubscriptionRevision } = createSubscriptionOperations({
    currentHubIdentity, subscriptionsAreShared, subscriptionsDocumentFor,
    refreshSharedSubscriptionsNow: refreshNow, pushSettingsToRenderer: host.pushSettingsToRenderer
  });
  const editor = createSubscriptionEditor({
    currentHubIdentity, subscriptionsAreShared, subscriptionsDocumentFor, queueSubscriptionOp,
    pendingOrphanedSubscriptions: pending, clearOrphanedSubscriptions, saveLocalSubscriptions,
    writeSharedSubscriptionsNow, cloudRuntime, cacheSharedSubscriptions
  });

  function refresh({ seedFromLocal = false } = {}) {
    return queueSubscriptionOp(hub => currentHubIdentity() === hub ? refreshNow(seedFromLocal) : false);
  }

  function receiveCloud(document: Document | null) {
    const settings = getSettings();
    // Discovery can run before the initial comparison with owned records.
    if (!document || (!settings.subscriptionsCacheHub && settings.subscriptions?.length)) return;
    if (cacheSharedSubscriptions(document, 'icloud')) host.pushSettingsToRenderer();
  }

  return {
    editor, currentHubIdentity, forPersistence, read, snapshot, refresh, receiveCloud,
    hasCloudDocument: () => !!subscriptionsDocumentFor('icloud'), maybeAdoptSharedSubscriptionRevision
  };
}
