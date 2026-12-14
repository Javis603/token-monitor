import type { CloudRuntime, Document, RecordWithId } from './editor.mts';

type HubSource = {
  kind: 'hub';
  read(): Promise<Document | null>;
  write(list: RecordWithId[], base: string): Promise<Document>;
};
type CloudSource = CloudRuntime & { reconcile(reason: string): Promise<unknown> };

type Reconciliation = {
  source: HubSource | { kind: 'icloud'; runtime: CloudSource };
  isCurrent(): boolean;
  localRecords(): RecordWithId[];
  seedFromLocal: boolean;
  commit(document: Document, pending: RecordWithId[]): boolean;
};

function isConflict(error: unknown): error is { code: 'stale_write'; current?: unknown } {
  return !!error && typeof error === 'object' && 'code' in error && error.code === 'stale_write';
}

// A 409 can carry the list that won a first-write race. An error body
// without a versioned list cannot take ownership of the device's records.
function hasWinner(value: unknown): value is Document {
  return !!value && typeof value === 'object'
    && 'updatedAt' in value && typeof value.updatedAt === 'string' && !!value.updatedAt
    && 'subscriptions' in value && Array.isArray(value.subscriptions);
}

async function readHub({ isCurrent, localRecords, seedFromLocal }: Reconciliation, hub: HubSource) {
  const document = await hub.read();
  if (!document || !isCurrent()) return null;
  const local = localRecords();
  // A timestamped empty list is an intentional deletion. A stats notice
  // may arrive before the initial reconciliation, but must never seed.
  if (document.updatedAt || !local.length) return document;
  if (!seedFromLocal) return null;
  try {
    const stored = await hub.write(local, '');
    return hasWinner(stored) ? stored : null;
  } catch (error) {
    if (!isConflict(error)) throw error;
    return hasWinner(error.current) ? error.current : null;
  }
}

async function readCloud({ isCurrent, localRecords, seedFromLocal }: Reconciliation, runtime: CloudSource) {
  await runtime.reconcile('subscription-refresh');
  if (!isCurrent()) return null;
  const held = runtime.getSubscriptions();
  if (held || !seedFromLocal) return held;
  const local = localRecords();
  if (!local.length) return null;
  try {
    const result = await runtime.saveSubscriptions(local, '');
    return result.winner ? { ...result.winner, revisionToken: result.revisionToken || '' } : null;
  } catch (error) {
    // The runtime reconciles a stale write before rejecting it.
    if (!isConflict(error)) throw error;
    return isCurrent() ? runtime.getSubscriptions() : null;
  }
}

export async function reconcileSubscriptions(request: Reconciliation) {
  const { source } = request;
  const document = source.kind === 'icloud'
    ? await readCloud(request, source.runtime)
    : await readHub(request, source);
  if (!document || !request.isCurrent()) return false;

  // All discovery paths, including a notification arriving before the
  // initial read, must preserve owned records before installing the cache.
  // A marked cache supplies no local records. Leave existing notices alone.
  const local = request.localRecords();
  if (!local.length) return request.commit(document, []);
  const shared = new Map(document.subscriptions.map(entry => [entry.id, entry]));
  const missing = local.filter(entry => entry.id && JSON.stringify(shared.get(entry.id)) !== JSON.stringify(entry));
  return request.commit(document, missing);
}
