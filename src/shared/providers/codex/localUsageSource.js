'use strict';

const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { resolveProxyConfig } = require('../../outboundFetch');
const { appVersion } = require('../../appVersion');
const { codexOAuthRequestContext, hashAccountKey } = require('./auth');
const { codexHomeDir } = require('./sessionMetadata');
const { CLOUD_ORIGINATOR, DOTS_ORIGINATORS, cloudThreadEnvironment, localExecutorIds, localThreadEnvironment } = require('./localExecutor');
const { createCloudOwnershipReader } = require('./cloudOwnership');
const { createLocalUsageStore, usageCounters } = require('./localUsageStore');

const APP_SERVER_URL = 'wss://codex-cloud-backend.chatgpt.com/';

function readAuth(options) {
  try {
    const auth = JSON.parse(fs.readFileSync(`${codexHomeDir(options)}/auth.json`, 'utf8'));
    return codexOAuthRequestContext(auth);
  } catch (_) {
    return null;
  }
}

function createLocalUsageSource(options = {}, deps = {}) {
  const env = options.env || process.env;
  const abortController = new AbortController();
  const store = options.store || createLocalUsageStore(options);
  const owner = randomUUID();
  const makeSocket = deps.makeSocket || ((context) => {
    const { Agent, EnvHttpProxyAgent, WebSocket } = require('undici');
    const proxy = resolveProxyConfig(env);
    const dispatcher = proxy.httpProxy || proxy.httpsProxy
      ? new EnvHttpProxyAgent(proxy) : new Agent({ connect: { timeout: 15000 } });
    const socket = new WebSocket(APP_SERVER_URL, {
      protocols: ['codex-app-server', 'codex-client.desktop', `openai-bearer.${context.accessToken}`],
      headers: {
        'X-OpenAI-Product-Sku': 'codex', originator: 'token-monitor',
        'User-Agent': `Token-Monitor/${appVersion()}`,
        'ChatGPT-Account-Id': context.accountId
      }, dispatcher
    });
    return { socket, destroy: () => dispatcher.destroy().catch(() => {}) };
  });
  // Local Work and cloud tasks are separate opt-ins sharing one connection.
  const workEnabled = options.workUsage !== false;
  const cloudEnabled = options.cloudUsage === true;
  const originators = [...(workEnabled ? DOTS_ORIGINATORS : []), ...(cloudEnabled ? [CLOUD_ORIGINATOR] : [])];
  const findExecutors = deps.localExecutorIds || (() => localExecutorIds({ ...options, signal: abortController.signal }));
  const readCloudOwnership = deps.readCloudOwnership || createCloudOwnershipReader(options);
  const authContext = deps.readAuth || (() => readAuth(options));
  const now = deps.now || (() => new Date());
  const pollMs = deps.pollMs || 5000;
  const requestTimeoutMs = deps.requestTimeoutMs || 15000;
  const threads = new Map();
  const pending = new Map();
  const subscribing = new Set();
  // Resume loads a live thread, not just a passive usage subscription. Keep
  // per-thread retry deadlines across socket reconnects to avoid recovery loops.
  const resumeRetries = new Map();
  let executorIds = new Set();
  let cloudThreadIds = new Set();
  let cloudOwnershipState = cloudEnabled ? 'signed-out' : 'disabled';
  let connection = null;
  let context = null;
  let timer = null;
  let handshakeTimer = null;
  let busy = false;
  let stopped = false;
  let started = false;
  let counter = 0;
  let retryAt = 0;
  let failures = 0;
  let discovery = Promise.resolve();
  let executorScan = Promise.resolve();
  let state = 'waiting';
  let lastFailureCode = null;
  let lastUsageAt = null;

  function changed() {
    if (!stopped) options.onChange?.();
  }

  function eligible(thread) {
    if (workEnabled) {
      const local = localThreadEnvironment(thread, executorIds);
      if (local) return { local, cloud: false };
    }
    if (cloudEnabled) {
      const local = cloudThreadEnvironment(thread, cloudThreadIds);
      if (local) return { local, cloud: true };
    }
    return null;
  }

  function disconnect(code = null) {
    const previous = connection;
    connection = null;
    if (handshakeTimer) clearTimeout(handshakeTimer);
    handshakeTimer = null;
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error('Codex local usage connection closed'));
    }
    pending.clear();
    threads.clear();
    subscribing.clear();
    if (previous) {
      try { previous.socket.close(); } catch (_) { /* Dispatcher closes the socket too. */ }
      previous.destroy?.();
    }
    if (code) {
      state = 'retrying';
      lastFailureCode = code;
      retryAt = Date.now() + Math.min(60000, pollMs * 2 ** Math.min(failures++, 4));
    } else state = stopped ? 'stopped' : 'waiting';
  }

  function request(method, params = {}) {
    return new Promise((resolve, reject) => {
      if (!connection || connection.socket.readyState !== 1) return reject(new Error('Codex local usage disconnected'));
      const id = ++counter;
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(new Error('Codex local usage request timed out'));
      }, requestTimeoutMs);
      pending.set(id, { resolve, reject, timer: timeout });
      try { connection.socket.send(JSON.stringify({ id, method, params })); } catch (_) {
        clearTimeout(timeout);
        pending.delete(id);
        reject(new Error('Codex local usage request failed'));
      }
    });
  }

  async function unsubscribe(threadId, current) {
    const entry = threads.get(threadId);
    if (!entry || entry.retiring || stopped || connection !== current) return;
    entry.retiring = true;
    try {
      await request('thread/unsubscribe', { threadId });
      if (connection === current && threads.get(threadId) === entry) threads.delete(threadId);
    } catch (_) {
      // If explicit cleanup fails, closing this connection releases its listeners.
      if (connection === current) disconnect('local-usage-unsubscribe-failed');
    }
  }

  async function subscribe(thread, current) {
    if (stopped || connection !== current) return;
    const match = eligible(thread);
    if (!match) {
      if (thread?.id && threads.has(thread.id)) {
        if (store.updateThread(hashAccountKey(context.accountId), thread.id, { nativeBacked: Boolean(thread.path) })) changed();
        await unsubscribe(thread.id, current);
      }
      return;
    }
    const { local, cloud } = match;
    const previous = threads.get(thread.id);
    if (previous?.retiring) return;
    if (previous && previous.cloud !== cloud) {
      await unsubscribe(thread.id, current);
      if (stopped || connection !== current) return;
      if (previous.resumed && !previous.disconnected) resumeRetries.delete(thread.id);
    } else if (previous) {
      previous.thread = thread;
      previous.local = local;
      if (store.updateThread(hashAccountKey(context.accountId), thread.id, {
        title: String(thread.name || '').trim(), turnEnded: thread.status?.type === 'idle'
      })) changed();
      // Normal idle completion is not failed recovery. A later active turn can
      // attach immediately even if this subscription only received its baseline.
      if (thread.status?.type === 'idle' && previous.resumed && !previous.disconnected) resumeRetries.delete(thread.id);
      if (thread.status?.type !== 'active' || previous.disconnected) await unsubscribe(thread.id, current);
      return;
    }
    // Missing/unknown status must not wake a stored thread either. Polling will
    // discover it if actual work makes it active later.
    if (thread.status?.type !== 'active') return;
    if (subscribing.has(thread.id)) return;
    const retry = resumeRetries.get(thread.id);
    if (retry && Date.now() < retry.at) return;
    const attempts = Math.min((retry?.attempts || 0) + 1, 5);
    const attemptRetry = { attempts, at: Date.now() + Math.min(300000, 30000 * 2 ** (attempts - 1)) };
    resumeRetries.set(thread.id, attemptRetry);
    subscribing.add(thread.id);
    // Install metadata before resume: the server can notify while its reply
    // is in flight. No turn/configuration/approval request is ever sent.
    threads.set(thread.id, { thread, local, cloud, baselinePending: true, turnModels: new Map() });
    try {
      await request('thread/resume', { threadId: thread.id, excludeTurns: true });
      if (connection === current) {
        const entry = threads.get(thread.id);
        if (entry) entry.resumed = true;
      }
    } catch (_) {
      // A timeout can arrive after the server attached the listener.
      if (connection === current) {
        // Completion can precede the reply and clear the deadline. A failed
        // resume still needs its backoff, even if the turn happened to finish.
        if (!resumeRetries.has(thread.id)) resumeRetries.set(thread.id, attemptRetry);
        await unsubscribe(thread.id, current);
      }
    } finally {
      if (connection === current) subscribing.delete(thread.id);
    }
  }

  async function discover(current) {
    let cursor = null;
    const cursors = new Set();
    const existing = [...threads.keys()];
    const seen = new Set();
    do {
      const page = await request('thread/list', {
        archived: false, limit: 100, sortKey: 'updated_at', sortDirection: 'desc',
        originators, ...(cursor ? { cursor } : {})
      });
      if (stopped || connection !== current) return;
      const candidates = Array.isArray(page.data) ? page.data : [];
      for (const thread of candidates) {
        if (typeof thread?.id !== 'string') continue;
        seen.add(thread.id);
        // Invalidate nonlocal metadata for the whole page before cleanup can
        // block the worker pool. The notification ownership guard then rejects
        // even queued entries, while subscribe still releases each listener.
        const entry = threads.get(thread.id);
        if (entry && eligible(thread)?.cloud !== entry.cloud) entry.thread = thread;
      }
      let index = 0;
      await Promise.all(Array.from({ length: Math.min(4, candidates.length) }, async () => {
        while (!stopped && connection === current && index < candidates.length) {
          const thread = candidates[index++];
          await subscribe(thread, current);
        }
      }));
      cursor = page.nextCursor || null;
      if (cursor && cursors.has(cursor)) throw new Error('Codex local usage invalid pagination');
      if (cursor) cursors.add(cursor);
    } while (cursor);
    for (const id of existing) if (!seen.has(id)) await unsubscribe(id, current);
    if (connection === current) {
      for (const id of resumeRetries.keys()) if (!seen.has(id) && !threads.has(id)) resumeRetries.delete(id);
    }
  }

  function notification(message, current) {
    const params = message.params || {};
    if (message.method === 'thread/started') {
      void subscribe(params.thread, current).catch(() => disconnect('local-usage-store-failed'));
      return;
    }
    const entry = threads.get(params.threadId);
    if (!entry || entry.retiring || entry.disconnected || eligible(entry.thread)?.cloud !== entry.cloud) return;
    const accountKey = hashAccountKey(context.accountId);
    const turnId = params.turnId || params.turn?.id;
    // The desktop schema's Turn has no model. A turn-linked reroute names the
    // execution model; otherwise the request uses Thread.model, the thread's
    // configured model, which discovery refreshes while the subscription lives.
    const reportedModel = message.method === 'model/rerouted' ? params.toModel : null;
    if (turnId && typeof reportedModel === 'string' && reportedModel.trim()) {
      entry.turnModels.set(turnId, reportedModel.trim());
      if (entry.turnModels.size > 32) entry.turnModels.delete(entry.turnModels.keys().next().value);
    }
    if (message.method === 'thread/tokenUsage/updated') {
      const total = usageCounters(params.tokenUsage?.total);
      const last = usageCounters(params.tokenUsage?.last);
      // Match the store's initial acceptance contract before consuming the
      // baseline; valid individual counters can still be inconsistent together.
      if (!turnId || !total || !last || Object.keys(last).some((key) => last[key] > total[key])) return;
      if (!store.claimObserver(owner)) { disconnect(); store.releaseObserver(owner); return; }
      // The hosted notification does not identify a restored snapshot. Treat
      // the first valid update on every subscription as a baseline.
      const baselineOnly = entry.baselinePending;
      if (store.observe({
        accountKey, thread: { ...entry.thread, model: entry.turnModels.get(turnId) || entry.thread.model }, ...entry.local, turnId,
        tokenUsage: params.tokenUsage, cloud: entry.cloud, baselineOnly, now: now()
      })) {
        resumeRetries.delete(params.threadId);
        lastUsageAt = now().toISOString();
        changed();
      }
      entry.baselinePending = false;
    } else if (message.method === 'turn/started' || message.method === 'turn/completed') {
      const ended = message.method === 'turn/completed';
      entry.thread.status = { type: ended ? 'idle' : 'active' };
      if (ended) resumeRetries.delete(params.threadId);
      if (store.updateThread(accountKey, params.threadId, { turnEnded: ended })) changed();
    } else if (message.method === 'thread/name/updated') {
      entry.thread.name = params.threadName || '';
      if (store.updateThread(accountKey, params.threadId, { title: entry.thread.name })) changed();
    } else if (message.method === 'thread/environment/disconnected') {
      if (params.environmentId === entry.local.environmentId) {
        entry.disconnected = true;
        const retry = resumeRetries.get(params.threadId);
        resumeRetries.set(params.threadId, {
          attempts: retry?.attempts || 0, at: Math.max(retry?.at || 0, Date.now() + 30000)
        });
      }
    }
  }

  function connect(next) {
    if (context?.accountId !== next.accountId) resumeRetries.clear();
    context = next;
    state = 'connecting';
    const current = makeSocket(next);
    connection = current;
    const socket = current.socket;
    const active = () => !stopped && connection === current;
    handshakeTimer = setTimeout(() => { if (active()) disconnect('local-usage-connect-timeout'); }, requestTimeoutMs);
    socket.addEventListener('open', () => {
      if (!active()) return;
      discovery = request('initialize', {
        clientInfo: { name: 'token_monitor', version: appVersion() }, capabilities: { experimentalApi: true }
      }).then(async () => {
        if (!active()) return;
        clearTimeout(handshakeTimer);
        handshakeTimer = null;
        socket.send(JSON.stringify({ method: 'initialized', params: {} }));
        state = 'connected';
        lastFailureCode = null;
        failures = 0;
        busy = true;
        await discover(current);
      }).catch(() => { if (active()) disconnect('local-usage-discovery-failed'); })
        .finally(() => { busy = false; });
    });
    socket.addEventListener('message', (event) => {
      if (!active() || typeof event.data !== 'string') return;
      let message;
      try { message = JSON.parse(event.data); } catch (_) { return; }
      // Ignore requests (including approvals) and all message/tool content.
      if (message.id != null) {
        if (message.method) return;
        const item = pending.get(message.id);
        if (!item) return;
        pending.delete(message.id);
        clearTimeout(item.timer);
        if (message.error) item.reject(new Error('Codex local usage RPC rejected'));
        else item.resolve(message.result);
        return;
      }
      try { notification(message, current); } catch (_) { disconnect('local-usage-store-failed'); }
    });
    socket.addEventListener('close', () => { if (active()) disconnect('local-usage-disconnected'); });
    socket.addEventListener('error', () => { if (active()) disconnect('local-usage-connect-failed'); });
  }

  async function poll() {
    if (stopped) return;
    try {
      if (!store.claimObserver(owner)) {
        disconnect();
        store.releaseObserver(owner);
        state = 'standby';
        return;
      }
      const next = authContext();
      const signedIn = Boolean(next?.accessToken && next.accountId && !next.isFedrampAccount);
      const probedIds = signedIn && workEnabled ? await findExecutors() : new Set();
      if (stopped) return;
      // A failed OS process probe is inconclusive. Keep the last observed owner
      // set so one slow `ps`/PowerShell call cannot tear down healthy usage capture.
      const ids = probedIds ?? executorIds;
      const ownerChanged = [...executorIds].sort().join() !== [...ids].sort().join();
      executorIds = ids;
      if (cloudEnabled) {
        const ownership = signedIn ? readCloudOwnership() : { ids: new Set(), state: 'signed-out' };
        cloudThreadIds = ownership.ids;
        cloudOwnershipState = ownership.state;
      }
      const wanted = signedIn && (ids.size > 0 || cloudEnabled);
      if (!wanted) {
        disconnect();
      } else if (connection && (ownerChanged || context.accessToken !== next.accessToken || context.accountId !== next.accountId)) {
        disconnect();
      }
      if (wanted) {
        if (!connection && Date.now() >= retryAt) connect(next);
        else if (state === 'connected' && !busy) {
          busy = true;
          const current = connection;
          discovery = discover(current).catch(() => { if (connection === current) disconnect('local-usage-discovery-failed'); })
            .finally(() => { busy = false; });
        }
      }
    } catch (_) {
      disconnect('local-usage-connect-failed');
    }
    finally {
      // Waiting for ownership is not evidence that no executor exists. Retry
      // the lease promptly so a yielding observer does not leave a slow gap.
      const interval = state === 'standby' || executorIds.size || cloudEnabled
        ? pollMs : Math.max(pollMs, deps.idlePollMs ?? 30000);
      if (!stopped) timer = setTimeout(() => { executorScan = poll(); }, interval);
    }
  }

  return {
    store,
    start() { if (!started && !stopped) { started = true; executorScan = poll(); } },
    stop() {
      stopped = true;
      abortController.abort();
      if (timer) clearTimeout(timer);
      timer = null;
      disconnect();
      store.releaseObserver(owner);
      if (!options.store) store.close();
    },
    whenIdle: () => Promise.all([executorScan, discovery]).then(() => {}),
    getDiagnostics: () => ({
      state, work: workEnabled, cloud: cloudEnabled, subscriptions: threads.size,
      localExecutors: executorIds.size, cloudThreadsCreatedHere: cloudThreadIds.size,
      cloudOwnershipState, lastFailureCode, lastUsageAt
    })
  };
}

module.exports = { createLocalUsageSource };
