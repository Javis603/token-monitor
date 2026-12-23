import {
  buildLiveActivityContentState,
  liveActivityRefreshAt, recoverActivityDevice,
  normalizeLiveActivityRegistration
} from './shared/liveActivity.js';
import { createLiveActivityPushClient } from './liveActivityPush.js';
import projectPages from './shared/projectPages.js';
import uploadDelta from './shared/uploadDelta.js';
import fixedRangeUploads from './shared/fixedRangeUploads.js';
import { FIXED_RANGE_HEADER, FIXED_RANGE_VERSION, legacyFixedRangeView, rangesMatchDeviceDay, redactDailyRangeSnapshot, removedPagedClients, restorePagedClientSessions } from './shared/fixedRangeSync.js';
import { publicLimits, projectLimitPlanLabels } from './shared/limits/core.js';
import subscriptionDisplay from './shared/subscriptionDisplay.js';
import currency from './shared/currency.js';
import syncContent from './shared/syncContent.js';
import {
  aggregateDevices,
  mergeSyncDeviceRecord, restoreDeviceHistory,
  aggregateHistory,
  stripSessionTextFromDeviceRecord
} from './shared/usage.js';
import { DEFAULT_STALE_AFTER_MS } from './shared/syncUploadInterval.js';
import { deviceHistoryRevision, historyPreview, historyRevision } from './shared/history.js';
import hubBuildIdentity from './shared/hubBuildIdentity.js';
import hubProtocol from './shared/hubProtocol.js';

const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,PUT,DELETE,OPTIONS',
  'access-control-allow-headers': 'authorization,content-type,x-token-monitor-secret,x-token-monitor-response,x-token-monitor-stream,x-token-monitor-upload,x-token-monitor-fixed-ranges'
};

// SQLite Durable Object storage allows 8 MB for the key and its value. Keep
// headroom for the serializer's per-value overhead.
const MAX_DEVICE_STORAGE_BYTES = 7 * 1024 * 1024;
const MAX_STREAM_DEVICE_BYTES = 4 * 1024 * 1024;

// Page admission only needs the committed observation and feature flags.
// Keep these separate from session details, history and title consent.
function deviceHead(record, bytes = new TextEncoder().encode(JSON.stringify(record)).byteLength) {
  const { updatedAt, fixedRangeObservedAt, periodWindows, projectsEnabled,
    allTimeProjectsOmitted, allTimeProjectsRevision } = record;
  return { updatedAt, fixedRangeObservedAt, periodWindows, projectsEnabled,
    allTimeProjectsOmitted, allTimeProjectsRevision, bytes };
}

function jsonResponse(status, payload, extra = {}, request = null) {
  const body = JSON.stringify(payload);
  const shouldCompress = hubProtocol.acceptsEncoding(request, 'gzip')
    && new TextEncoder().encode(body).byteLength >= 1024;
  const responseBody = shouldCompress
    ? new Blob([body]).stream().pipeThrough(new CompressionStream('gzip'))
    : body;
  return new Response(responseBody, {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...(shouldCompress ? { 'content-encoding': 'gzip', vary: 'accept-encoding' } : {}),
      ...CORS_HEADERS,
      ...extra
    },
    ...(shouldCompress ? { encodeBody: 'manual' } : {})
  });
}

// Bound the request body before JSON materialization, including requests
// without Content-Length.
async function readBoundedJson(request) {
  const reader = request.body?.getReader();
  if (!reader) return JSON.parse('');
  const chunks = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > uploadDelta.MAX_UPLOAD_BYTES) {
        await reader.cancel();
        throw Object.assign(new Error('payload_too_large'), { status: 413 });
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const body = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
  return JSON.parse(new TextDecoder().decode(body));
}

function textResponse(status, body, contentType = 'text/plain; charset=utf-8') {
  return new Response(body, { status, headers: { 'content-type': contentType, ...CORS_HEADERS } });
}

function requestSecret(request) {
  const auth = request.headers.get('authorization') || '';
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  const headerSecret = String(request.headers.get('x-token-monitor-secret') || '').trim();
  if (headerSecret) return headerSecret;
  // Compatibility path for iOS widget runtimes that cannot set Authorization.
  // Prefer a header; do not add this fallback to new first-party clients.
  try {
    const url = new URL(request.url);
    return String(url.searchParams.get('secret') || '').trim();
  } catch (_) { return ''; }
}

// Compare SHA-256 digests rather than the raw strings, so the compare always
// runs over 32 bytes and never leaks the secret's length. Web Crypto's standard
// surface has no timing-safe compare (Cloudflare's crypto.subtle.timingSafeEqual
// is a non-standard extension the Node test runner lacks), hence the XOR loop.
async function timingSafeEqualText(actual, expected) {
  const encoder = new TextEncoder();
  const digest = async (value) => new Uint8Array(
    await crypto.subtle.digest('SHA-256', encoder.encode(String(value ?? '')))
  );
  const [left, right] = await Promise.all([digest(actual), digest(expected)]);
  let mismatch = 0;
  for (let i = 0; i < left.length; i += 1) mismatch |= left[i] ^ right[i];
  return mismatch === 0;
}

async function isAuthorized(request, expectedSecret) {
  if (!expectedSecret) return true;
  return timingSafeEqualText(requestSecret(request), expectedSecret);
}

const SUBSCRIPTIONS_KEY = 'subscriptions';
const SETTINGS_PREFIX = 'sync-settings:';
const TITLE_POLICY_PREFIX = 'title-policy:';

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return textResponse(204, '');
    const id = env.HUB.idFromName('hub');
    const stub = env.HUB.get(id);
    return stub.fetch(request);
  }
};

// Pages live under their range name and offset, so a changed page replaces
// its row in place. Day ranges keep their keys as the 31-day window slides.
// Content-hash and revision keys are earlier formats, replaced on the next publish.
const RANGE_PAGE_KEYS = 'range';
// Superseded by the stamp fields in the range index; removed on the next publish.
const LEGACY_RANGE_STAMP_PREFIX = 'fixedRangeRevision:';

function fixedRangePageKey(deviceId, index, page) {
  const prefix = `fixedRangePage:${encodeURIComponent(deviceId)}:`;
  if (index.pageKeys === RANGE_PAGE_KEYS) {
    const [name, entry] = Object.entries(index.ranges)
      .find(([, range]) => page >= range.firstPage && page < range.firstPage + range.pageCount);
    return `${prefix}range:${name}:${page - entry.firstPage}`;
  }
  return index.pageHashes ? `${prefix}sha256:${index.pageHashes[page]}` : `${prefix}${index.revision}:${page}`;
}

function fixedRangePageKeys(deviceId, index) {
  return Array.from({ length: index?.pageCount || 0 }, (_, page) => fixedRangePageKey(deviceId, index, page));
}

// The fields ingest acknowledgements and stats compare with the accepted usage.
function fixedRangeStamp(index) {
  return index?.revision && index.day ? {
    observedAt: index.observedAt, revision: index.revision, day: index.day, daily: Object.hasOwn(index.ranges, index.day)
  } : undefined;
}

function readFixedRangePages(storage, deviceId, index) {
  return Promise.all(Array.from({ length: index.pageCount }, (_, page) => storage.get(fixedRangePageKey(deviceId, index, page))));
}

function sortJsonObjectKeys(_key, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
}

export class HubDO {
  constructor(state, env) {
    this.state = state;
    this.uploadBaselines = uploadDelta.createUploadBaselines();
    this.fixedRangeUploads = fixedRangeUploads.createFixedRangeUploads();
    this.projectUploads = projectPages.createProjectUploads();
    this.unchangedProjectPages = new WeakMap();
    this.fixedRangeStamps = null;
    this.env = env;
    this.sseClients = new Set();
    this.heartbeatTimer = null;
    this.broadcastTimer = null;
    this.lastSseContentKey = '';
    this.lastSseStats = null;
    this.streamRevision = 0;
    this.sseGeneration = 0;
    this.broadcastTail = Promise.resolve();
    this.pendingBroadcast = null;
    this.broadcasting = false;
    this.encoder = new TextEncoder();
    this.apns = createLiveActivityPushClient({ env });
    const configuredMinInterval = Number(env?.TOKEN_MONITOR_APNS_MIN_INTERVAL_MS);
    this.apnsMinIntervalMs = Number.isFinite(configuredMinInterval)
      ? Math.max(0, configuredMinInterval)
      : 15000;
    this.liveActivityPushPromise = null;
    this.liveActivityPushTimer = null;
    this.lastLiveActivityPushAt = 0;
    this.liveActivityPushPending = false;
    this.mutationTail = Promise.resolve();
    this.titlePrivacyServerEnabled = null;
    this.titlePrivacyCleanup = null;
    this.ready = this.scheduleTitlePrivacy();
  }

  async clearFixedRanges(storage, deviceId, index, retainedKeys = new Set()) {
    if (this.legacyRangeView?.deviceId === deviceId) this.legacyRangeView = null;
    for (const key of new Set(fixedRangePageKeys(deviceId, index))) {
      if (!retainedKeys.has(key)) await storage.delete(key);
    }
  }

  // Free-plan Durable Objects allow 100,000 written rows a day, and live sync
  // publishes every few seconds. Write only pages whose content changed.
  async publishFixedRanges(storage, deviceId, previous, snapshot, day) {
    const { pages, ...fields } = snapshot;
    const index = { ...fields, day, pageCount: pages.length, pageKeys: RANGE_PAGE_KEYS };
    const inPlace = previous?.pageKeys === RANGE_PAGE_KEYS;
    const stored = new Map(inPlace ? fixedRangePageKeys(deviceId, previous).map((key, page) => [key, previous.pageHashes[page]]) : []);
    const pageHashes = [];
    const writes = [];
    // Resolve reused pages before any write can replace their source row.
    for (const [page, rows] of pages.entries()) {
      const key = fixedRangePageKey(deviceId, index, page);
      let hash = rows.hash;
      if (!hash) {
        const digest = await crypto.subtle.digest('SHA-256', this.encoder.encode(JSON.stringify(rows, sortJsonObjectKeys)));
        hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
      }
      pageHashes.push(hash);
      if (stored.get(key) === hash) continue;
      let value = rows;
      if (rows.hash) {
        const source = previous?.pageHashes?.indexOf(hash) ?? -1;
        value = source < 0 ? undefined : await storage.get(fixedRangePageKey(deviceId, previous, source));
        if (!Array.isArray(value)) return false;
      }
      writes.push([key, value]);
    }
    for (const [key, value] of writes) await storage.put(key, value);
    const next = { ...index, pageHashes };
    await storage.put(`fixedRanges:${deviceId}`, next);
    if (!previous?.day) await storage.delete(`${LEGACY_RANGE_STAMP_PREFIX}${deviceId}`);
    await this.clearFixedRanges(storage, deviceId, previous, new Set(fixedRangePageKeys(deviceId, next)));
    this.setFixedRangeStamp(deviceId, next);
    return true;
  }

  async retireFixedRanges(storage, deviceId, index) {
    await this.clearFixedRanges(storage, deviceId, index);
    await storage.put(`fixedRanges:${deviceId}`, fixedRangeUploads.retireFixedRangeSnapshot(index));
    await storage.delete(`${LEGACY_RANGE_STAMP_PREFIX}${deviceId}`);
    this.setFixedRangeStamp(deviceId, undefined);
  }

  setFixedRangeStamp(deviceId, index) {
    const stamp = fixedRangeStamp(index);
    if (stamp) this.fixedRangeStamps?.set(deviceId, stamp);
    else this.fixedRangeStamps?.delete(deviceId);
  }

  // Call inside the mutation lane. A failed transaction drops the cache.
  async loadFixedRangeStamps() {
    if (this.fixedRangeStamps) return this.fixedRangeStamps;
    const storage = this.state.storage;
    const stamps = new Map();
    for (const [key, stamp] of await storage.list({ prefix: LEGACY_RANGE_STAMP_PREFIX })) {
      stamps.set(key.slice(LEGACY_RANGE_STAMP_PREFIX.length), stamp);
    }
    for (const [key, index] of await storage.list({ prefix: 'fixedRanges:' })) {
      const stamp = fixedRangeStamp(index);
      if (stamp) stamps.set(key.slice('fixedRanges:'.length), stamp);
    }
    this.fixedRangeStamps = stamps;
    return stamps;
  }

  async revokeFixedRangeTitles(storage, id, index, record) {
    const day = record?.periodWindows?.today?.key;
    let safe;
    if (day && Object.hasOwn(index.ranges || {}, day)) {
      const pages = await readFixedRangePages(storage, id, index);
      if (pages.every(Array.isArray)) safe = redactDailyRangeSnapshot({ ...index, pages }, day);
    }
    if (!safe || !await this.publishFixedRanges(storage, id, index, safe, day)) {
      await this.retireFixedRanges(storage, id, index);
    }
  }

  async clearProjectPages(storage, id, index) {
    if (!index) return;
    for (let page = 0; page < index.pageCount; page++) {
      await storage.delete(`projectPage:${id}:${page}`);
    }
    await storage.delete(`projectIndex:${id}`);
  }

  async handleProjectPages(request, url) {
    const id = url.searchParams.get('deviceId') || '';
    if (!id) return jsonResponse(400, { error: 'deviceId_required' });
    const key = `projectIndex:${id}`;
    if (request.method === 'PUT') {
      let payload;
      try { payload = await readBoundedJson(request); }
      catch (error) { return jsonResponse(error.status === 413 ? 413 : 400, { error: 'bad_project_page' }); }
      const result = await this.mutate(async () => {
        const storage = this.state.storage;
        const device = this.deviceHeads.get(id);
        const previous = await storage.get(key);
        const baseRows = payload?.baseRevision && previous?.revision === payload.baseRevision
          && Number.isInteger(payload.page) && payload.page >= 0 && payload.page < previous.pageCount
          ? await storage.get(`projectPage:${id}:${payload.page}`) : undefined;
        const expanded = projectPages.expandProjectPage(payload, previous?.revision, baseRows);
        if (!expanded) return { status: 409 };
        // Track only server-expanded arrays. The upload stage owns their lifetime.
        if (baseRows && !payload.changes.length) this.unchangedProjectPages.set(expanded.rows, previous.revision);
        const result = this.projectUploads.accept(id, expanded, device, previous);
        if (result.snapshot) {
          const { pages, ...index } = result.snapshot;
          const hash = await crypto.subtle.digest('SHA-256', this.encoder.encode(JSON.stringify(pages.flat())));
          const revision = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
          if (revision !== index.revision) return { status: 400 };
          await this.withStorageTransaction(async storage => {
            for (const [page, rows] of pages.entries()) {
              if (previous && this.unchangedProjectPages.get(rows) === previous.revision) continue;
              await storage.put(`projectPage:${id}:${page}`, rows);
            }
            for (let page = pages.length; page < previous?.pageCount; page++) {
              await storage.delete(`projectPage:${id}:${page}`);
            }
            await storage.put(key, index);
          });
        }
        return result;
      });
      if (result.snapshot) this.queueBroadcast();
      return jsonResponse(result.status, result.status === 200 ? { complete: result.complete } : { error: 'project_page_rejected' });
    }
    if (request.method === 'GET') {
      return this.mutate(async () => {
        const storage = this.state.storage;
        const device = this.deviceHeads.get(id);
        const index = await storage.get(key);
        const snapshot = projectPages.projectSnapshotMatches(device, index) ? index : undefined;
        const { status, body, page } = projectPages.projectPageResponse(snapshot, url.searchParams.get('revision'), url.searchParams.get('page'));
        if (status !== 200) return jsonResponse(status, { error: 'project_page_unavailable' });
        if (body) return jsonResponse(200, body);
        const rows = await storage.get(`projectPage:${id}:${page}`);
        return rows ? jsonResponse(200, { rows }) : jsonResponse(404, { error: 'project_page_unavailable' });
      });
    }
    return jsonResponse(405, { error: 'method_not_allowed' });
  }

  async handleFixedRanges(request, url) {
    const deviceId = url.searchParams.get('deviceId') || '';
    if (!deviceId) return jsonResponse(400, { error: 'deviceId_required' });
    const key = `fixedRanges:${deviceId}`;
    if (request.method === 'PUT') {
      let payload;
      try { payload = await readBoundedJson(request); }
      catch (error) { return jsonResponse(error.status === 413 ? 413 : 400, { error: 'bad_fixed_range_page' }); }
      const result = await this.mutate(() => this.withStorageTransaction(async (storage) => {
        const pages = fixedRangeUploads.fixedRangeRequestPages(payload);
        if (!pages) return jsonResponse(400, { error: 'bad_fixed_range_page' });
        const device = this.deviceHeads.get(deviceId);
        const policy = await storage.get(`${TITLE_POLICY_PREFIX}${deviceId}`);
        const preserveTitles = syncContent.acceptsSessionTitles(this.syncSessionTitles, policy, pages[0]?.sessionTitleSyncGeneration);
        const previous = await storage.get(key);
        let accepted;
        for (const page of pages) {
          let published = previous;
          if (previous && previous.revision === page?.revision && Number.isInteger(page.page) && page.page >= 0) {
            const rows = previous.pageCount === 0 && page.page === 0 ? []
              : page.page < previous.pageCount
                ? await storage.get(fixedRangePageKey(deviceId, previous, page.page)) : undefined;
            published = { ...previous, rows };
          }
          accepted = this.fixedRangeUploads.accept(deviceId, page, device, preserveTitles, published);
          if (accepted.needsBaseRows) {
            const baseRows = await storage.get(fixedRangePageKey(deviceId, previous, page.delta.basePage));
            if (!baseRows) return jsonResponse(409, { error: 'fixed_range_revision_mismatch' });
            accepted = this.fixedRangeUploads.accept(deviceId, page, device, preserveTitles, { ...previous, baseRows });
          }
          if (accepted.status !== 200) return jsonResponse(accepted.status, {
            error: accepted.status === 409 ? 'fixed_range_revision_mismatch' : 'bad_fixed_range_page'
          });
        }
        const { complete, snapshot } = accepted;
        if (snapshot && !await this.publishFixedRanges(storage, deviceId, previous, snapshot, device.periodWindows.today.key)) {
          return jsonResponse(409, { error: 'fixed_range_revision_mismatch' });
        }
        return jsonResponse(200, { complete });
      }));
      if (result.ok && (await result.clone().json()).complete) {
        this.queueBroadcast();
        this.scheduleLiveActivityPush();
      }
      return result;
    }
    if (request.method !== 'GET') return jsonResponse(405, { error: 'method_not_allowed' });
    const index = await this.state.storage.get(key);
    const device = this.deviceHeads.get(deviceId);
    if (!index?.revision || !fixedRangeUploads.hasCurrentFixedRangeObservation(device) || index.observedAt !== device.updatedAt
      || !rangesMatchDeviceDay(index.ranges, device.periodWindows?.today?.key)) {
      return jsonResponse(404, { error: 'not_found' });
    }
    const day = device.periodWindows?.today?.key;
    const legacy = url.searchParams.get('daily') !== '1' && Object.hasOwn(index.ranges, day);
    let view = index;
    let legacyPages;
    if (legacy) {
      const cacheKey = JSON.stringify([deviceId, index.revision]);
      if (this.legacyRangeView?.key !== cacheKey) {
        const pages = await readFixedRangePages(this.state.storage, deviceId, index);
        if (pages.some(page => !Array.isArray(page))) return jsonResponse(404, { error: 'not_found' });
        this.legacyRangeView = { key: cacheKey, deviceId, ...legacyFixedRangeView(index.ranges, pages, day) };
      }
      legacyPages = this.legacyRangeView.pages;
      view = { ...index, ranges: this.legacyRangeView.ranges, pageCount: legacyPages.length };
    }
    if (!url.searchParams.has('page')) {
      const { retiredRevisions: _retired, pageHashes: _hashes, pageKeys: _keys, day: _day, ...metadata } = view;
      return jsonResponse(200, metadata, {}, request);
    }
    if (url.searchParams.get('revision') !== index.revision) {
      return jsonResponse(409, { error: 'fixed_range_revision_mismatch' });
    }
    const page = url.searchParams.get('page');
    const rows = /^(0|[1-9]\d*)$/.test(page) && Number(page) < view.pageCount
      ? legacyPages?.[Number(page)] ?? await this.state.storage.get(fixedRangePageKey(deviceId, index, Number(page))) : null;
    return rows ? jsonResponse(200, { rows }, {}, request) : jsonResponse(404, { error: 'not_found' });
  }

  // Storage awaits allow request interleaving. Every record/policy/config write
  // shares this lane, including startup cleanup and device deletion. The DO
  // input gate also prevents requests from entering during a compound mutation.
  mutate(callback) {
    const operation = this.mutationTail.then(async () => {
      if (!this.state.blockConcurrencyWhile) return callback();
      // Throwing inside the input gate resets the DO. Return expected validation
      // and CAS failures through it, then reject outside without dropping SSE.
      const outcome = await this.state.blockConcurrencyWhile(async () => {
        try { return { value: await callback() }; } catch (error) { return { error }; }
      });
      if (outcome.error) throw outcome.error;
      return outcome.value;
    });
    this.mutationTail = operation.catch(() => {});
    return operation;
  }

  async withStorageTransaction(callback) {
    try {
      return await (this.state.storage.transaction
        ? this.state.storage.transaction(callback)
        : callback(this.state.storage));
    } catch (error) {
      this.fixedRangeStamps = null;
      throw error;
    }
  }

  get syncSessionTitles() {
    return syncContent.syncSessionTitlesEnabled(this.env.TOKEN_MONITOR_SYNC_SESSION_TITLES);
  }

  async cleanTitlePrivacy() {
    this.uploadBaselines.clear();
    const enabled = this.syncSessionTitles;
    this.deviceHeads = await this.withStorageTransaction(async (storage) => {
      const heads = new Map();
      const policies = await storage.list({ prefix: TITLE_POLICY_PREFIX });
      for (const [key, policy] of policies) {
        if (key.startsWith(TITLE_POLICY_PREFIX) && !enabled && policy?.enabled === true) {
          await storage.put(key, syncContent.suspendTitlePolicy(policy));
        }
      }
      const rangeIndexes = policies.size ? await storage.list({ prefix: 'fixedRanges:' }) : [];
      for (const [key, index] of rangeIndexes) {
        const id = key.slice('fixedRanges:'.length);
        const policy = policies.get(`${TITLE_POLICY_PREFIX}${id}`);
        if (index?.titleGeneration && !syncContent.acceptsSessionTitles(enabled, policy, index.titleGeneration)) {
          await this.revokeFixedRangeTitles(storage, id, index, await storage.get(`dev:${id}`));
        }
      }
      const devices = await storage.list({ prefix: 'dev:' });
      for (const [key, record] of devices) {
        if (!key.startsWith('dev:')) continue;
        const policy = policies.get(`${TITLE_POLICY_PREFIX}${record.deviceId}`);
        const safe = stripSessionTextFromDeviceRecord(record, {
          preserveSessionTitles: enabled && syncContent.normalizeTitlePolicy(policy).enabled
        });
        const body = JSON.stringify(safe);
        if (body !== JSON.stringify(record)) await storage.put(key, safe);
        heads.set(key.slice(4), deviceHead(safe, this.encoder.encode(body).length));
      }
      return heads;
    });
    this.streamDevices = null;
    this.titlePrivacyServerEnabled = enabled;
  }

  scheduleTitlePrivacy() {
    if (this.titlePrivacyCleanup) return this.titlePrivacyCleanup;
    const operation = this.mutate(async () => {
      // Recheck inside the mutation lane so concurrent readers share one scan.
      if (this.titlePrivacyServerEnabled !== this.syncSessionTitles) await this.cleanTitlePrivacy();
    });
    this.titlePrivacyCleanup = operation;
    const settled = () => { this.titlePrivacyCleanup = null; };
    // Attach the rejection handler immediately, before the first request exists.
    // The original promise still rejects to callers; the next read retries.
    operation.then(settled, settled);
    return operation;
  }

  async ensureTitlePrivacy() {
    while (this.titlePrivacyCleanup || this.titlePrivacyServerEnabled !== this.syncSessionTitles) {
      await this.scheduleTitlePrivacy();
    }
  }

  async getSyncSettings(kind) {
    return await this.state.storage.get(`${SETTINGS_PREFIX}${kind}`) || syncContent.emptySharedSyncDocument();
  }

  async setSyncSettings(kind, payload) {
    return this.mutate(async () => {
      const next = syncContent.nextSharedSyncDocument(kind, await this.getSyncSettings(kind), payload);
      await this.state.storage.put(`${SETTINGS_PREFIX}${kind}`, next);
      return next;
    });
  }

  async setSyncTitlePolicy(deviceId, enabled, owner, claim) {
    const { policy, changed } = await this.mutate(() => this.withStorageTransaction(async (storage) => {
      if (enabled === true && !this.syncSessionTitles) {
        const error = new Error('session title sync is disabled on the server');
        error.code = 'forbidden';
        throw error;
      }
      const key = `${TITLE_POLICY_PREFIX}${deviceId}`;
      const previous = await storage.get(key);
      const { current: next, changed: policyChanged } = syncContent.updateTitlePolicy(previous, enabled, owner, claim);
      if (!policyChanged) return { policy: next, changed: false };
      this.uploadBaselines.forget(deviceId);
      await storage.put(key, next);
      let head;
      if (!enabled || (claim && previous?.owner !== owner)) {
        const record = await storage.get(`dev:${deviceId}`);
        if (record) {
          const safe = stripSessionTextFromDeviceRecord(record);
          await storage.put(`dev:${deviceId}`, safe);
          head = deviceHead(safe);
        }
        const rangeKey = `fixedRanges:${deviceId}`;
        const rangeIndex = await storage.get(rangeKey);
        if (rangeIndex?.titleGeneration) {
          await this.revokeFixedRangeTitles(storage, deviceId, rangeIndex, record);
        }
      }
      this.fixedRangeUploads.discard(deviceId);
      return { policy: next, changed: true, head };
    }).then(result => {
      if (result.head) {
        this.deviceHeads.set(deviceId, result.head);
        this.streamDevices = null;
      }
      return result;
    }));
    // Agents revalidate an enabled policy every minute; that stores nothing, so
    // only a stored change broadcasts, matching the Node Hub.
    if (changed) this.broadcast('sync-titles').catch(() => {});
    return policy;
  }

  get secret() {
    return String(this.env.TOKEN_MONITOR_SECRET || '').trim();
  }

  get staleAfterMs() {
    return Number(this.env.STALE_AFTER_MS || DEFAULT_STALE_AFTER_MS);
  }

  get publicStatsEnabled() {
    return ['1', 'true', 'yes', 'on'].includes(String(this.env.PUBLIC_STATS_ENABLED || '').trim().toLowerCase());
  }

  // Devices live under the `dev:` prefix; the shared subscription document is a
  // single key outside it, so listDevices() never picks it up.
  async getSubscriptions() {
    const stored = await this.state.storage.get(SUBSCRIPTIONS_KEY);
    return stored || subscriptionDisplay.emptySubscriptionDocument();
  }

  async listDevices() {
    await this.ensureTitlePrivacy();
    if (this.streamDevices) return Array.from(this.streamDevices.values());
    // Warm the stream snapshot in the write lane so a late list cannot undo
    // a concurrent ingest or title scrub. Preserve storage's device ordering.
    if (this.sseClients.size && this.streamFits()) {
      return this.mutate(async () => {
        const entries = this.streamDevices || await this.state.storage.list({ prefix: 'dev:' });
        if (this.sseClients.size && this.streamFits()) this.streamDevices = entries;
        return Array.from(entries.values());
      });
    }
    const entries = await this.state.storage.list({ prefix: 'dev:' });
    return Array.from(entries.values());
  }

  streamFits() {
    let total = 0;
    for (const { bytes } of this.deviceHeads.values()) {
      total += bytes;
      if (total > MAX_STREAM_DEVICE_BYTES) return false;
    }
    return true;
  }

  async getStats(devices) {
    devices ??= await this.listDevices();
    const stats = aggregateDevices(devices, this.staleAfterMs);
    stats.staleAfterMs = this.staleAfterMs;
    const history = aggregateHistory(devices);
    stats.historyPreview = historyPreview(history);
    stats.historyRevision = historyRevision(history);
    stats.deviceHistoryRevision = deviceHistoryRevision(devices);
    return stats;
  }

  // The version of the shared subscription list, never the list itself. A device
  // compares it against the copy it holds and re-reads only when it has been
  // overtaken, so learning about another device's edit costs nothing in the
  // steady state and does not put what the user pays into every frame.
  //
  // Deliberately not folded into getStats(): /api/public/stats is the one
  // unauthenticated route, it is built by spreading whatever getStats() returns,
  // and the money document is the last thing that should be reached for on that
  // path. Adding it here means the public route neither reads it nor has to
  // remember to drop it back out — every caller below is behind the secret.
  async statsWithSubscriptionVersion() {
    const devices = await this.listDevices();
    const stats = await this.getStats(devices);
    stats.subscriptionsUpdatedAt = (await this.getSubscriptions())?.updatedAt || '';
    const projectDevices = devices.filter(device => device.allTimeProjectsRevision);
    const projectIndexes = projectDevices.length ? await this.state.storage.list({ prefix: 'projectIndex:' }) : new Map();
    stats.allTimeProjectRevisions = Object.fromEntries(projectDevices.flatMap(device => {
      const index = projectIndexes.get(`projectIndex:${device.deviceId}`);
      return projectPages.projectSnapshotMatches(device, index) ? [[device.deviceId, index.revision]] : [];
    }));
    const rangeStamps = this.fixedRangeStamps ?? await this.mutate(() => this.loadFixedRangeStamps());
    stats.fixedRangeRevisions = Object.fromEntries(devices.filter(fixedRangeUploads.hasCurrentFixedRangeObservation).flatMap(({ deviceId, updatedAt, periodWindows }) => {
      const stamp = rangeStamps.get(deviceId);
      return stamp?.observedAt === updatedAt && stamp.day === periodWindows?.today?.key ? [[deviceId, stamp.revision]] : [];
    }));
    const syncSettings = Object.fromEntries(await Promise.all(syncContent.SHARED_SYNC_KINDS.map(async kind => [kind, await this.getSyncSettings(kind)])));
    stats.syncSettingsRevisions = Object.fromEntries(Object.entries(syncSettings).map(([kind, document]) => [kind, document.revision]));
    return projectLimitPlanLabels(stats, syncSettings.limitAccountPresentation.value);
  }

  async listLiveActivities() {
    const entries = await this.state.storage.list({ prefix: 'activity:' });
    return Array.from(entries.values());
  }

  async registerLiveActivity(input) {
    const registration = normalizeLiveActivityRegistration(input);
    // Re-registering the same token can change preferences within one millisecond.
    // A late APNs result belongs to this exact stored registration, not its token.
    registration.registrationID = crypto.randomUUID();
    await this.mutate(() => this.state.storage.put(`activity:${registration.activityID}`, registration));
    this.scheduleLiveActivityPush();
    return registration;
  }

  async unregisterLiveActivity(activityID) {
    const key = `activity:${String(activityID || '').trim()}`;
    await this.mutate(() => this.state.storage.delete(key));
  }

  keepAlive(promise) {
    if (typeof this.state.waitUntil === 'function') this.state.waitUntil(promise);
  }

  scheduleLiveActivityPush() {
    if (!this.apns.enabled) return;
    this.liveActivityPushPending = true;
    if (this.liveActivityPushPromise || this.liveActivityPushTimer) return;
    const waitMs = Math.max(0, this.lastLiveActivityPushAt + this.apnsMinIntervalMs - Date.now());
    // Hold the entire delay + dispatch + cleanup chain in the DO lifetime.
    this.liveActivityPushPromise = new Promise((resolve) => {
      this.liveActivityPushTimer = setTimeout(() => {
        this.liveActivityPushTimer = null;
        resolve();
      }, waitMs);
    }).then(async () => {
      this.liveActivityPushPending = false;
      this.lastLiveActivityPushAt = Date.now();
      const registrations = (await this.listLiveActivities()).filter(row => row.preferences?.liveActivityEnabled !== false);
      if (!registrations.length) return;
      const now = Date.now();
      const devices = await this.listDevices();
      for (const [i, device] of devices.entries()) {
        if (!device.sessionDetailsOmitted) continue;
        const index = await this.state.storage.get(`fixedRanges:${device.deviceId}`);
        devices[i] = await recoverActivityDevice(device, index,
          page => this.state.storage.get(fixedRangePageKey(device.deviceId, index.revision, page)), now);
      }
      const stats = aggregateDevices(devices, this.staleAfterMs, now);
      await this.scheduleLiveActivityRefresh(stats);
      await this.pushLiveActivityStats(stats, registrations);
    }).catch((error) => {
      console.warn(`ActivityKit push update failed: ${error.message}`);
    }).finally(() => {
      this.liveActivityPushPromise = null;
      if (this.liveActivityPushPending) this.scheduleLiveActivityPush();
    });
    this.keepAlive(this.liveActivityPushPromise);
  }

  // A running session that goes quiet changes the island's agent count without
  // any ingest to trigger a push; a Durable Object alarm survives eviction.
  async scheduleLiveActivityRefresh(stats) {
    const storage = this.state.storage;
    if (typeof storage?.setAlarm !== 'function') return;
    const refreshAt = liveActivityRefreshAt(stats);
    if (refreshAt === null) await storage.deleteAlarm?.();
    else await storage.setAlarm(refreshAt);
  }

  async alarm() {
    this.scheduleLiveActivityPush();
    await this.liveActivityPushPromise;
  }

  async pushLiveActivityStats(stats, registrations) {
    registrations ??= await this.listLiveActivities();
    if (!registrations.length || !this.apns.enabled) return;
    const results = await Promise.allSettled(registrations.map(async (registration) => {
      if (registration.preferences?.liveActivityEnabled === false) {
        return { registration, result: null };
      }
      const state = buildLiveActivityContentState(stats, registration);
      const result = await this.apns.send(registration.token, state);
      return { registration, result };
    }));
    for (const outcome of results) {
      if (outcome.status === 'rejected') {
        console.warn(`ActivityKit push update failed: ${outcome.reason?.message || 'transport error'}`);
        continue;
      }
      const { registration, result } = outcome.value;
      if (!result?.invalid) continue;
      await this.mutate(async () => {
        const key = `activity:${registration.activityID}`;
        const current = await this.state.storage.get(key);
        if (current?.token === registration.token
          && current?.registeredAt === registration.registeredAt
          && current?.registrationID === registration.registrationID) {
          await this.state.storage.delete(key);
        }
      });
    }
  }

  ensureHeartbeat() {
    if (this.heartbeatTimer || this.sseClients.size === 0) return;
    let pending = false;
    this.heartbeatTimer = setInterval(async () => {
      if (pending) return;
      pending = true;
      const generation = this.sseGeneration;
      try {
        // A replaced DO can keep its old timer/response alive without receiving
        // new ingests. Storage access checks ownership before a heartbeat can
        // keep those orphaned streams looking healthy. This key is never written.
        await this.state.storage.get('sse-liveness', { noCache: true });
        if (generation !== this.sseGeneration) return;
        const chunk = this.encoder.encode(': hb\n\n');
        for (const client of this.sseClients) {
          if (!client.pendingBytes) this.writeEncoded(client, chunk);
        }
      } catch (error) {
        if (generation === this.sseGeneration) {
          for (const client of this.sseClients) this.dropClient(client, error);
        }
      } finally {
        pending = false;
      }
    }, 30000);
  }

  dropClient(client, error = null) {
    this.sseClients.delete(client);
    client.onDrop?.();
    try {
      Promise.resolve(error ? client.writer.abort?.(error) : client.writer.close?.()).catch(() => {});
    } catch (_) {}
    if (this.sseClients.size === 0 && this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.sseClients.size === 0) {
      this.streamDevices = null;
      this.lastSseContentKey = '';
      this.lastSseStats = null;
      this.sseGeneration++;
      this.pendingBroadcast?.resolve();
      this.pendingBroadcast = null;
      if (this.broadcastTimer) clearTimeout(this.broadcastTimer);
      this.broadcastTimer = null;
    }
  }

  // Same bound as the Node Hub: frames queue in order behind the write in
  // flight up to SSE_BACKLOG_LIMIT_BYTES of unresolved writes; past that, the
  // connection skips frames and resyncs once every accepted write has settled.
  writeEncoded(client, chunk) {
    if (!this.sseClients.has(client)) return false;
    const pendingBytes = client.pendingBytes || 0;
    if (pendingBytes && (client.needsSnapshot || pendingBytes + chunk.byteLength > client.backlogLimit)) {
      client.needsSnapshot = true;
      return false;
    }
    if (!pendingBytes) client.backlogLimit = chunk.byteLength + hubProtocol.SSE_BACKLOG_LIMIT_BYTES;
    client.pendingBytes = pendingBytes + chunk.byteLength;
    let write;
    try { write = client.writer.write(chunk); }
    catch (_) { this.dropClient(client); return false; }
    Promise.resolve(write).then(() => {
      if (!this.sseClients.has(client)) return;
      client.pendingBytes -= chunk.byteLength;
      if (client.pendingBytes || !client.needsSnapshot) return;
      client.needsSnapshot = false;
      // Resync to the baseline the last fan-out established, so the next
      // update resumes with freshness or delta frames, not another snapshot.
      client.streamRevision = null;
      if (this.writeEncoded(client, this.encoder.encode(hubProtocol.encodeSseEvent('stats', {
        type: 'stats', reason: 'snapshot', stats: this.lastSseStats, at: new Date().toISOString(),
        ...(client.deltaEvents ? { revision: this.streamRevision } : {})
      }))) && client.deltaEvents) client.streamRevision = this.streamRevision;
    }, () => this.dropClient(client)).catch(() => this.dropClient(client));
    return true;
  }

  fanoutSseFrames(frames) {
    // Encode only selected frames, once for all peers that need the same bytes.
    const chunks = new Map();
    for (const client of this.sseClients) {
      const frame = hubProtocol.sseFrameForClient(frames, client);
      if (!frame) continue;
      if (!chunks.has(frame)) chunks.set(frame, this.encoder.encode(frame));
      if (this.writeEncoded(client, chunks.get(frame)) && client.deltaEvents) client.streamRevision = frames.revision;
    }
  }

  publishStats(reason, allowFreshness) {
    // One active read and one pending batch, shared by all waiting updates.
    // A later ingest must not downgrade an explicit mutation's full snapshot.
    if (this.pendingBroadcast) {
      if (!allowFreshness) Object.assign(this.pendingBroadcast, { reason, allowFreshness: false });
      return this.pendingBroadcast.promise;
    }
    const batch = { reason, allowFreshness, generation: this.sseGeneration };
    batch.promise = new Promise((resolve, reject) => Object.assign(batch, { resolve, reject }));
    this.pendingBroadcast = batch;
    this.broadcastTail = batch.promise.catch(() => {});
    this.state.waitUntil?.(this.broadcastTail);
    if (!this.broadcasting) {
      this.broadcasting = true;
      void this.drainBroadcasts();
    }
    return batch.promise;
  }

  async drainBroadcasts() {
    while (this.pendingBroadcast) {
      const batch = this.pendingBroadcast;
      this.pendingBroadcast = null;
      try {
        if (this.sseClients.size && batch.generation === this.sseGeneration) {
          const stats = await this.statsWithSubscriptionVersion();
          if (this.sseClients.size && batch.generation === this.sseGeneration) {
            const frames = hubProtocol.prepareSseFanout({
              reason: batch.reason, stats, at: new Date().toISOString(),
              lastContentKey: this.lastSseContentKey,
              previousStats: this.lastSseStats,
              revision: ++this.streamRevision,
              ...hubProtocol.sseClientKinds(this.sseClients), allowFreshness: batch.allowFreshness
            });
            this.lastSseContentKey = frames.contentKey;
            this.lastSseStats = stats;
            this.fanoutSseFrames(frames);
          }
        }
        batch.resolve();
      } catch (error) { batch.reject(error); }
    }
    this.broadcasting = false;
  }

  broadcast(reason = 'update') {
    if (this.broadcastTimer) clearTimeout(this.broadcastTimer);
    this.broadcastTimer = null;
    return this.publishStats(reason, false);
  }

  flushBroadcast() {
    if (this.broadcastTimer) clearTimeout(this.broadcastTimer);
    this.broadcastTimer = null;
    return this.publishStats('ingest', true);
  }

  queueBroadcast() {
    if (this.sseClients.size === 0 || this.broadcastTimer) return;
    this.broadcastTimer = setTimeout(() => {
      this.broadcastTimer = null;
      void this.flushBroadcast().catch(() => {});
    }, 100);
  }

  async fetch(request) {
    const url = new URL(request.url);
    await this.ensureTitlePrivacy();

    if (url.pathname === '/api/health') {
      return jsonResponse(200, {
        ok: true,
        role: 'hub',
        runtime: 'cloudflare-worker',
        version: 1,
        hubBuild: hubBuildIdentity.currentHubBuild('cloudflare-worker'),
        deviceCount: this.deviceHeads.size,
        secretRequired: Boolean(this.secret),
        liveActivityPushEnabled: Boolean(this.apns.enabled),
        now: new Date().toISOString()
      }, {}, request);
    }

    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/api/public/stats') {
      if (!this.publicStatsEnabled) return jsonResponse(404, { error: 'not_found' });
      const stats = await this.getStats();
      const { devices, limits, periods, ...rest } = stats;
      delete rest.deviceHistoryRevision;
      return jsonResponse(200, {
        ok: true,
        source: 'cloudflare-worker',
        deviceCount: devices.length,
        limits: publicLimits(limits),
        periods: publicPeriods(periods),
        ...rest
      }, { 'cache-control': 'public, max-age=15, s-maxage=15' }, request);
    }

    // A Worker is an internet-facing URL with no trusted-LAN fallback, so it must
    // never serve data unauthenticated. Without a secret every data route is refused
    // (health and the opt-in, already-scrubbed /api/public/stats are handled above).
    if (!this.secret) {
      return jsonResponse(503, { error: 'secret_required', message: 'TOKEN_MONITOR_SECRET must be set on the worker; unauthenticated access is refused.' });
    }
    if (!(await isAuthorized(request, this.secret))) return jsonResponse(401, { error: 'unauthorized' });

    if (url.pathname === '/api/all-time-projects') return this.handleProjectPages(request, url);
    if (url.pathname === '/api/fixed-ranges') return this.handleFixedRanges(request, url);

    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/api/sync/content') {
      return jsonResponse(200, syncContent.syncContentCapability(this.syncSessionTitles));
    }
    const settingsMatch = url.pathname.match(/^\/api\/sync\/settings\/(modelAliases|customPricing|limitAccountPresentation)$/);
    if (settingsMatch && (request.method === 'GET' || request.method === 'HEAD')) {
      return jsonResponse(200, { ok: true, ...(await this.getSyncSettings(settingsMatch[1])) });
    }
    const titlesMatch = url.pathname.match(/^\/api\/sync\/titles\/([^/]+)$/);
    if (request.method === 'PUT' && (settingsMatch || titlesMatch)) {
      try {
        const payload = await request.json();
        if (settingsMatch) {
          const next = await this.setSyncSettings(settingsMatch[1], payload);
          this.broadcast('sync-settings').catch(() => {});
          return jsonResponse(200, { ok: true, ...next });
        }
        const { enabled, owner, claim } = syncContent.parseTitlePolicyRequest(payload);
        const policy = await this.setSyncTitlePolicy(decodeURIComponent(titlesMatch[1]), enabled, owner, claim);
        return jsonResponse(200, { ok: true, ...policy });
      } catch (error) {
        if (error.code === 'stale_write') return jsonResponse(409, { error: 'stale_write', ...error.current });
        if (error.code === 'forbidden' || error.code === 'title_owner_changed') {
          return jsonResponse(403, { error: error.code, message: error.message });
        }
        return jsonResponse(400, { error: 'bad_request', message: error.message });
      }
    }

    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/api/stats') {
      return jsonResponse(200, await this.statsWithSubscriptionVersion(), {}, request);
    }

    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/api/devices') {
      const devices = await this.listDevices();
      const presentation = (await this.getSyncSettings('limitAccountPresentation')).value;
      return jsonResponse(200, projectLimitPlanLabels({ devices: devices.map(fixedRangeUploads.withoutFixedRangeObservation) }, presentation), {}, request);
    }

    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/api/history') {
      const devices = await this.listDevices();
      return jsonResponse(200, aggregateHistory(devices), {}, request);
    }

    if (request.method === 'POST' && url.pathname === '/api/live-activities/register') {
      let payload;
      try { payload = await request.json(); }
      catch (error) { return jsonResponse(400, { error: 'bad_request', message: error.message }); }
      try {
        const registration = await this.registerLiveActivity(payload);
        return jsonResponse(200, {
          ok: true,
          activityID: registration.activityID,
          pushEnabled: Boolean(this.apns.enabled)
        });
      } catch (error) {
        if (error.message === 'invalid_live_activity_registration') {
          return jsonResponse(400, { error: error.message });
        }
        throw error;
      }
    }

    if (request.method === 'DELETE' && url.pathname.startsWith('/api/live-activities/')) {
      let activityID;
      try { activityID = decodeURIComponent(url.pathname.slice('/api/live-activities/'.length)); }
      catch (_) { return jsonResponse(400, { error: 'invalid_live_activity_id' }); }
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(activityID)) {
        return jsonResponse(400, { error: 'invalid_live_activity_id' });
      }
      await this.unregisterLiveActivity(activityID);
      return jsonResponse(200, { ok: true, activityID });
    }

    if (request.method === 'GET' && url.pathname === '/api/stats/stream') {
      const stats = await this.statsWithSubscriptionVersion();
      const { readable, writable } = new TransformStream();
      const writer = writable.getWriter();
      const client = {
        writer, freshnessEvents: hubProtocol.wantsFreshnessEvents(request),
        deltaEvents: hubProtocol.wantsDeltaEvents(request), streamRevision: null
      };
      if (this.sseClients.size === 0) {
        this.lastSseContentKey = hubProtocol.hubStatsContentKey(stats);
        this.lastSseStats = stats;
        if (client.deltaEvents) client.streamRevision = this.streamRevision;
      }
      this.sseClients.add(client);
      this.writeEncoded(client, this.encoder.encode(hubProtocol.encodeSseEvent('snapshot', {
        type: 'stats', reason: 'snapshot', stats, at: new Date().toISOString(),
        ...(Number.isSafeInteger(client.streamRevision) ? { revision: client.streamRevision } : {})
      })));
      this.ensureHeartbeat();
      const onAbort = () => this.dropClient(client);
      request.signal.addEventListener('abort', onAbort, { once: true });
      client.onDrop = () => request.signal.removeEventListener('abort', onAbort);
      if (request.signal.aborted) this.dropClient(client);
      return new Response(readable, {
        status: 200,
        headers: {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache, no-transform',
          'connection': 'keep-alive',
          'x-accel-buffering': 'no',
          ...CORS_HEADERS
        }
      });
    }

    if (request.method === 'POST' && ['/api/ingest', '/api/ingest/delta', '/api/ingest/compact'].includes(url.pathname)) {
      const compact = url.pathname === '/api/ingest/compact';
      const delta = compact || url.pathname === '/api/ingest/delta';
      let payload;
      try { payload = await readBoundedJson(request); }
      catch (error) {
        return jsonResponse(error.status === 413 ? 413 : 400, {
          error: error.status === 413 ? 'payload_too_large' : 'bad_request', message: error.message
        });
      }
      let record, upload, allTimeProjectsRevision = null, fixedRangeRevision = null, historyCalendarRetained = false;
      try {
        record = await this.mutate(async () => {
          const incoming = delta ? this.uploadBaselines.prepare(payload) : payload;
          if (!incoming || (!incoming.deviceId && !incoming.id)) throw Object.assign(new Error('deviceId_required'), { status: 400, code: 'deviceId_required' });
          const deviceId = String(incoming.deviceId || incoming.id);
          const policy = await this.state.storage.get(`${TITLE_POLICY_PREFIX}${deviceId}`);
          const existing = await this.state.storage.get(`dev:${deviceId}`);
          if (compact) {
            const stamp = (await this.loadFixedRangeStamps()).get(deviceId);
            if (!fixedRangeUploads.hasCurrentFixedRangeObservation(existing) || existing.updatedAt !== incoming.updatedAt
              || stamp?.daily !== true || stamp.observedAt !== incoming.updatedAt
              || stamp.day !== incoming.periodWindows?.today?.key) {
              throw Object.assign(new Error('fixed_range_revision_mismatch'), { status: 409, code: 'fixed_range_revision_mismatch' });
            }
          }
          const removed = removedPagedClients(existing, incoming);
          let previousWithSessions = existing;
          if (removed.length && fixedRangeUploads.hasCurrentFixedRangeObservation(existing)) {
            const index = await this.state.storage.get(`fixedRanges:${deviceId}`);
            if (index?.revision && index.observedAt === existing.updatedAt
              && Object.hasOwn(index.ranges, existing.periodWindows?.today?.key)) {
              const pages = await readFixedRangePages(this.state.storage, deviceId, index);
              if (pages.every(Array.isArray)) previousWithSessions = restorePagedClientSessions(existing, index.ranges, pages, removed);
            }
          }
          const preserveSessionTitles = syncContent.acceptsSessionTitles(this.syncSessionTitles, policy, incoming.sessionTitleSyncGeneration);
          const next = compact ? restoreDeviceHistory(existing, incoming) : mergeSyncDeviceRecord(previousWithSessions, {
            ...incoming, receivedAt: new Date().toISOString()
          }, { preserveSessionTitles });
          historyCalendarRetained = !compact && incoming.history?.dailyTotalsOmitted > 0
            && Boolean(incoming.history.dailyTotalsRevision)
            && incoming.history.dailyTotalsRevision === next.history?.dailyTotalsRevision
            && next.history.summary?.activeDaysComplete === true;
          const storageKey = `dev:${next.deviceId}`;
          const encoder = new TextEncoder();
          const bodyBytes = encoder.encode(JSON.stringify(next)).byteLength;
          const storageBytes = encoder.encode(storageKey).byteLength + bodyBytes;
          if (storageBytes > MAX_DEVICE_STORAGE_BYTES) {
            throw Object.assign(new Error('payload_too_large'), { status: 413, code: 'payload_too_large' });
          }
          // The private clock uses the storage headroom, outside the device
          // budget exposed to existing producers.
          fixedRangeUploads.rememberFixedRangeObservation(next, existing);
          const projectsChanged = (existing?.projectsEnabled !== false) !== (next.projectsEnabled !== false);
          const dayChanged = existing?.periodWindows?.today?.key !== next.periodWindows?.today?.key;
          if (projectsChanged) {
            await this.withStorageTransaction(async storage => {
              const index = await storage.get(`fixedRanges:${deviceId}`);
              if (index?.revision) await this.retireFixedRanges(storage, deviceId, index);
              if (next.projectsEnabled === false) {
                await this.clearProjectPages(storage, deviceId, await storage.get(`projectIndex:${deviceId}`));
              }
              await storage.put(storageKey, next);
            });
          } else {
            await this.state.storage.put(storageKey, next);
          }
          this.deviceHeads.set(next.deviceId, deviceHead(next, next.fixedRangeObservedAt ? undefined : bodyBytes));
          if (this.streamDevices) {
            if (this.streamDevices.has(storageKey) && this.streamFits()) this.streamDevices.set(storageKey, next);
            else this.streamDevices = null;
          }
          if (existing?.allTimeProjectsRevision !== next.allTimeProjectsRevision) this.projectUploads.discard(deviceId);
          if (next.allTimeProjectsRevision) {
            const index = await this.state.storage.get(`projectIndex:${deviceId}`);
            if (projectPages.projectSnapshotMatches(next, index)) allTimeProjectsRevision = index.revision;
          }
          if (existing?.updatedAt !== next.updatedAt || dayChanged || projectsChanged) this.fixedRangeUploads.discard(deviceId);
          if (!projectsChanged && request.headers.get(FIXED_RANGE_HEADER) === FIXED_RANGE_VERSION
            && fixedRangeUploads.hasCurrentFixedRangeObservation(next)) {
            const stamp = (await this.loadFixedRangeStamps()).get(deviceId);
            if (stamp?.observedAt === next.updatedAt && stamp.day === next.periodWindows?.today?.key) fixedRangeRevision = stamp.revision;
          }
          if (!compact) this.uploadBaselines.forget(deviceId);
          if (!compact && (delta || request.headers.get(uploadDelta.UPLOAD_HEADER) === uploadDelta.UPLOAD_VERSION)) {
            upload = this.uploadBaselines.commit(deviceId, stripSessionTextFromDeviceRecord(incoming, { preserveSessionTitles }));
          }
          return next;
        });
      } catch (error) {
        if (error.status) return jsonResponse(error.status, { error: error.code });
        throw error;
      }
      this.queueBroadcast();
      this.scheduleLiveActivityPush();
      const response = {
        ok: true, deviceId: record.deviceId,
        ...(record.allTimeProjectsRevision ? { allTimeProjectPages: 1, allTimeProjectsRevision } : {}),
        ...(request.headers.get(FIXED_RANGE_HEADER) === FIXED_RANGE_VERSION ? { fixedRanges: 1, fixedRangeDelta: 1, fixedRangeBatch: 1, fixedRangeIndexDelta: 1, dailySessionRanges: 1, fixedRangeRevision } : {}),
        ...(upload ? { upload } : {}),
        ...(historyCalendarRetained ? { historyCalendarRetained: true } : {})
      };
      return jsonResponse(
        200,
        hubProtocol.wantsMinimalResponse(request)
          ? response
          : { ...response, stats: await this.statsWithSubscriptionVersion() },
        {},
        request
      );
    }

    // Shared by every device on this hub rather than owned by one of them, and
    // behind the same secret gate as every other data route: this is the one
    // place the user records money. It is never part of /api/public/stats, which
    // is built from device records alone.
    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/api/subscriptions') {
      return jsonResponse(200, { ok: true, ...(await this.getSubscriptions()) });
    }

    // Writes are taken on the version 2 route only, matching the Node hub: an
    // older device's write to the old route would put every record back without
    // plan history, unbinding, custom services and credits.
    if (request.method === 'PUT' && url.pathname === '/api/subscriptions') {
      return jsonResponse(426, { error: 'client_outdated', message: 'update Token Monitor on this device to edit subscriptions' });
    }

    if (request.method === 'PUT' && url.pathname === '/api/v2/subscriptions') {
      let payload;
      try { payload = await readBoundedJson(request); }
      catch (error) {
        return jsonResponse(error.status || 400, { error: error.status ? error.message : 'bad_request', message: error.message });
      }
      // A non-array would normalize to an empty list and store as a perfectly
      // successful replacement, wiping records that exist nowhere else. An
      // intentional clear still sends [].
      if (!Array.isArray(payload?.subscriptions)) {
        return jsonResponse(400, { error: 'bad_request', message: 'subscriptions must be an array' });
      }
      const result = await this.mutate(async () => {
        const stored = await this.getSubscriptions();
        // Staleness first, matching the Node hub: a stale write is exactly the case
        // where the client needs the stored document back to re-base, and answering
        // 400 for a request that is both stale and malformed would withhold it.
        if (subscriptionDisplay.isStaleSubscriptionWrite(stored, payload?.baseUpdatedAt)) {
          return jsonResponse(409, { error: 'stale_write', ...stored });
        }
        // A currency with no exchange rate would be coerced to USD and reported as
        // an amount the user never entered.
        const unsupported = subscriptionDisplay.findUnsupportedCurrency(payload.subscriptions, currency.CURRENCY_CODES);
        if (unsupported) {
          return jsonResponse(400, {
            error: 'bad_request',
            message: `unsupported currency: ${unsupported}`
          });
        }
        const next = subscriptionDisplay.subscriptionDocument(payload.subscriptions, {
          previousUpdatedAt: stored?.updatedAt,
          currencyApi: { normalizeCurrency: currency.normalizeCurrency }
        });
        await this.state.storage.put(SUBSCRIPTIONS_KEY, next);
        // Same reason ingest broadcasts: the other devices are holding a copy that
        // has just been overtaken, and without this they only find out on their
        // next poll — which is five minutes apart while the stream is up.
        return { next };
      });
      if (result instanceof Response) return result;
      const { next } = result;
      this.broadcast('subscriptions').catch(() => {});
      return jsonResponse(200, { ok: true, ...next });
    }

    if (request.method === 'DELETE' && url.pathname.startsWith('/api/devices/')) {
      const deviceId = decodeURIComponent(url.pathname.slice('/api/devices/'.length));
      await this.mutate(() => this.withStorageTransaction(async (storage) => {
        this.uploadBaselines.forget(deviceId);
        const key = `${TITLE_POLICY_PREFIX}${deviceId}`;
        await storage.put(key, syncContent.nextTitlePolicy(await storage.get(key), false));
        await storage.delete(`dev:${deviceId}`);
        await this.clearProjectPages(storage, deviceId, await storage.get(`projectIndex:${deviceId}`));
        this.projectUploads.discard(deviceId);
        const rangeKey = `fixedRanges:${deviceId}`;
        await this.clearFixedRanges(storage, deviceId, await storage.get(rangeKey));
        await storage.delete(rangeKey);
        await storage.delete(`${LEGACY_RANGE_STAMP_PREFIX}${deviceId}`);
        this.setFixedRangeStamp(deviceId, undefined);
        this.fixedRangeUploads.discard(deviceId);
      }).then(() => {
        this.deviceHeads.delete(deviceId);
        this.streamDevices?.delete(`dev:${deviceId}`);
      }));
      this.broadcast('delete').catch(() => {});
      this.scheduleLiveActivityPush();
      return jsonResponse(200, { ok: true, deviceId });
    }

    return jsonResponse(404, { error: 'not_found' });
  }
}

function publicPeriods(periods) {
  return Object.fromEntries(Object.entries(periods || {}).map(([name, period]) => {
    const safePeriod = { ...(period || {}) };
    delete safePeriod.projects;
    return [name, {
      ...safePeriod,
      sessions: Object.fromEntries(Object.entries(period?.sessions || {}).map(([key, session]) => {
      const {
        projectId, projectLabel, projectPath,
        title, sessionTitle, session_title, name, preview, firstUserMessage, first_user_message,
        customTitle, custom_title, aiTitle, ai_title,
        ...safe
      } = session;
      return [key, safe];
      }))
    }];
  }));
}

export { publicPeriods };
