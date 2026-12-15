import type { Document, RecordWithId } from './editor.mts';

type EmbeddedHub = {
  getSubscriptions(): unknown;
  setSubscriptions(list: unknown, base: string): Document | Promise<Document>;
};

export type HubAccess = {
  effectiveHubConfig(): { url: string | null; secret?: string };
  embeddedHub(): EmbeddedHub | null;
  fetchFromHub(url: string, options: RequestInit): Promise<Pick<Response, 'ok' | 'status' | 'json'>>;
};

function record(value: unknown): value is RecordWithId {
  return !!value && typeof value === 'object' && 'id' in value && typeof value.id === 'string' && !!value.id;
}

// A successful HTTP status alone cannot confirm a list or an adoption.
// Only the initial GET may return an unwritten document with no revision.
export function hubDocument(value: unknown, initial = false): Document | null {
  if (!value || typeof value !== 'object' || !('updatedAt' in value) || typeof value.updatedAt !== 'string'
    || !('subscriptions' in value) || !Array.isArray(value.subscriptions) || !value.subscriptions.every(record)) return null;
  if (!value.updatedAt && !(initial && !value.subscriptions.length)) return null;
  return { updatedAt: value.updatedAt, subscriptions: value.subscriptions };
}

export function createSubscriptionHub(access: HubAccess) {
  // Resolve the endpoint and credentials for each request. A slow Hub must
  // not block every edit in its lane indefinitely.
  function request(path: string, init: RequestInit) {
    const { url, secret } = access.effectiveHubConfig();
    if (!url) throw new Error('hub not configured');
    const headers = new Headers(init.headers);
    if (secret) headers.set('authorization', `Bearer ${secret}`);
    return access.fetchFromHub(url.replace(/\/$/, '') + path, {
      ...init, headers, signal: AbortSignal.timeout(15_000)
    });
  }

  async function readRemote() {
    const response = await request('/api/subscriptions', {});
    if (!response.ok) throw new Error(`Hub ${response.status}`);
    return response.json();
  }

  async function read() {
    // The embedded store may contain a legacy or partially migrated document.
    const hub = access.embeddedHub();
    const doc = hubDocument(await (hub ? hub.getSubscriptions() : readRemote()), true);
    if (!doc) throw new Error('Invalid Hub subscription list');
    return doc;
  }

  async function write(list: unknown, baseUpdatedAt: string) {
    const hub = access.embeddedHub();
    if (hub) return hub.setSubscriptions(list, baseUpdatedAt);
    // Never fall back to v1, which would strip plan history and custom icons.
    const response = await request('/api/v2/subscriptions', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ subscriptions: list, baseUpdatedAt })
    });
    if (response.status === 404) throw Object.assign(new Error('hub_outdated'), { code: 'hub_outdated' });
    if (response.status === 409) {
      const current: unknown = await response.json().catch(() => null);
      throw Object.assign(new Error('stale_write'), { code: 'stale_write', current });
    }
    if (!response.ok) throw Object.assign(new Error(`Hub ${response.status}`), { code: 'rejected', status: response.status });
    const stored = hubDocument(await response.json().catch(() => null));
    if (!stored) throw Object.assign(new Error('write_failed'), { code: 'write_failed' });
    return stored;
  }

  return { read, write };
}
