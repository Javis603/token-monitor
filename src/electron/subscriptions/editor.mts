import { isDeepStrictEqual } from 'node:util';
import subscriptionDisplay from '../../shared/subscriptionDisplay.js';
import currency from '../../shared/currency.js';
import type { IpcMain, WebContents } from 'electron';
import type { createSubscriptionOperations } from './operations.mts';

export type RecordWithId = { id: string };
export type Document = { subscriptions: RecordWithId[]; updatedAt?: string; revisionToken?: string };
type Edit = { list: unknown; version: string } | { orphans: RecordWithId[] };
export type CloudRuntime = {
  getSubscriptions(): Document | null;
  saveSubscriptions(list: unknown, revision: string): Promise<{
    winner?: Document | null; revisionToken?: string; errors?: unknown[];
  }>;
};

type Host = {
  currentHubIdentity(): string;
  subscriptionsAreShared(): boolean;
  queueSubscriptionOp: ReturnType<typeof createSubscriptionOperations>['queueSubscriptionOp'];
  subscriptionsDocumentFor(hub: string): Document | null;
  pendingOrphanedSubscriptions(): RecordWithId[];
  clearOrphanedSubscriptions(): boolean;
  saveLocalSubscriptions(list: unknown, version: string): void;
  writeSharedSubscriptionsNow(list: unknown, hub: string, version: string): Promise<{ stored: Document; refreshed: boolean }>;
  cloudRuntime(): CloudRuntime | null;
  cacheSharedSubscriptions(doc: Document & { version: 1 }, hub: string): boolean;
};

function failure(code: string, refreshed = false) {
  return Object.assign(new Error(code), { code, refreshed });
}

// Only the message survives IPC. Never expose a server response or a credential.
export function subscriptionWriteFailureCode(error: unknown, cloud = false) {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  switch (code) {
    case 'rejected': return 'hub_rejected';
    case 'stale_write':
    case 'write_failed':
    case 'hub_changed':
    case 'hub_outdated': return code;
    case 'icloud_unavailable':
    case 'icloud_stopped':
    case 'icloud_adoption_unconfirmed': return cloud ? code : 'hub_unreachable';
    default: return cloud ? 'icloud_write_failed' : 'hub_unreachable';
  }
}

// Normalize once before sending so generated period IDs and timestamps
// are stable when comparing the Hub's reply. Do not silently coerce a price.
function recordsForHub(records: RecordWithId[]) {
  if (subscriptionDisplay.findUnsupportedCurrency(records, currency.CURRENCY_CODES)) throw failure('rejected');
  const normalized = subscriptionDisplay.normalizeSubscriptions(records, { currencyApi: currency });
  if (normalized.length !== records.length) throw failure('write_failed');
  return normalized;
}

function confirmAdoption(expected: RecordWithId[], winner: Document, refreshed: boolean) {
  const records = new Map(winner.subscriptions.map(entry => [entry.id, entry]));
  if (expected.some(entry => !isDeepStrictEqual(records.get(entry.id), entry))) {
    throw failure('stale_write', refreshed);
  }
}

export function createSubscriptionEditor(host: Host) {
  function checkHub(hub: string) {
    if (hub !== host.currentHubIdentity()) throw failure('hub_changed');
  }

  // A normal edit keeps the version its form opened on. Adoption instead reads
  // and merges inside the queue, after any earlier edits to the same list.
  async function write(hub: string, edit: Edit) {
    const cloud = hub === 'icloud' ? host.cloudRuntime() : null;
    if (hub === 'icloud' && !cloud) throw failure('icloud_unavailable');
    let list: unknown;
    let version: string;
    let adopting: RecordWithId[] | undefined;
    if ('orphans' in edit) {
      adopting = cloud ? edit.orphans : recordsForHub(edit.orphans);
      const held = cloud ? cloud.getSubscriptions() : host.subscriptionsDocumentFor(hub);
      const merged = new Map((held?.subscriptions || []).map(entry => [entry.id, entry]));
      for (const orphan of adopting) merged.set(orphan.id, orphan);
      list = [...merged.values()];
      version = (cloud ? held?.revisionToken : held?.updatedAt) || '';
    } else {
      ({ list, version } = edit);
    }
    if (!cloud) {
      const { stored, refreshed } = await host.writeSharedSubscriptionsNow(list, hub, version);
      checkHub(hub);
      if (adopting) confirmAdoption(adopting, stored, refreshed);
      return;
    }

    const result = await cloud.saveSubscriptions(list, version);
    checkHub(hub);
    if (host.cloudRuntime() !== cloud) throw failure('hub_changed');
    const winner = result.winner;
    const refreshed = !!winner && host.cacheSharedSubscriptions({
      version: 1, updatedAt: winner.updatedAt || '', subscriptions: winner.subscriptions,
      revisionToken: result.revisionToken || ''
    }, hub);
    if (!adopting) return;
    if (!winner || result.errors?.length) throw failure('icloud_adoption_unconfirmed', refreshed);
    confirmAdoption(adopting, winner, refreshed);
  }

  async function save(list: unknown, base?: { hub?: string; updatedAt?: string }) {
    const hub = String(base?.hub || '');
    checkHub(hub);
    const version = String(base?.updatedAt || '');
    if (!host.subscriptionsAreShared()) return host.saveLocalSubscriptions(list, version);
    await host.queueSubscriptionOp(() => {
      checkHub(hub);
      return write(hub, { list, version });
    });
  }

  async function decide(hub: string, action: 'adopt' | 'discard') {
    checkHub(hub);
    const pending = host.pendingOrphanedSubscriptions();
    if (!pending.length) return;
    // A settings save can rebuild equivalent records. Compare content, not
    // array identity, before applying a decision to the list still on screen.
    const expected = JSON.stringify(pending);
    function checkPending(refreshed = false) {
      checkHub(hub);
      if (JSON.stringify(host.pendingOrphanedSubscriptions()) !== expected) throw failure('stale_write', refreshed);
    }
    await host.queueSubscriptionOp(async () => {
      checkPending();
      if (action === 'adopt') {
        await write(hub, { orphans: pending });
        checkPending(true);
      }
      if (!host.clearOrphanedSubscriptions()) throw failure('write_failed', action === 'adopt');
    });
  }

  return { save, decide };
}

type Delivery = {
  editor: ReturnType<typeof createSubscriptionEditor>;
  currentHubIdentity(): string;
  settingsForRenderer(): object;
  syncDockSurfaces(settings: object): void;
  windows(): ({ isDestroyed(): boolean; webContents: Pick<WebContents, 'send'> } | null)[];
};

export function registerSubscriptionIpc(ipcMain: Pick<IpcMain, 'handle'>, host: Delivery) {
  const { editor } = host;

  // The sender consumes the reply or re-reads on rejection. Echoing a push
  // to it would repaint the editor while the user is working.
  function publish(sender: WebContents) {
    const payload = host.settingsForRenderer();
    host.syncDockSurfaces(payload);
    for (const win of host.windows()) {
      if (!win || win.isDestroyed() || win.webContents === sender) continue;
      try { win.webContents.send('settings:push', payload); } catch { /* closing */ }
    }
    return payload;
  }

  async function run(sender: WebContents, operation: () => Promise<void>) {
    const hub = host.currentHubIdentity();
    try {
      await operation();
    } catch (error) {
      // The editor re-reads the selected Hub. An earlier Hub's rejection
      // cannot explain the list the user will see there.
      if (hub !== host.currentHubIdentity()) throw new Error('hub_changed', { cause: error });
      // A 409 may already have installed the winner. The next stats stamp
      // then matches the cache and won't trigger another refresh.
      if (error && typeof error === 'object' && 'refreshed' in error && error.refreshed) {
        publish(sender);
      }
      throw new Error(subscriptionWriteFailureCode(error, hub === 'icloud'), { cause: error });
    }
    return publish(sender);
  }

  ipcMain.handle('subscriptions:save', (event, list, base) => run(event.sender, () => editor.save(list, base)));
  ipcMain.handle('subscriptions:adoptOrphans', (event, hub) => run(event.sender, () => editor.decide(hub, 'adopt')));
  ipcMain.handle('subscriptions:discardOrphans', (event, hub) => run(event.sender, () => editor.decide(hub, 'discard')));
}
