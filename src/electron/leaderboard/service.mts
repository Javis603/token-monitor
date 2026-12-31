import { setImmediate as nextTurn } from 'node:timers/promises';
import leaderboardModel from '../../shared/leaderboardModel.js';
import leaderboardRead from '../../shared/leaderboardRead.js';
import { signIn } from './login.mts';
import { cancelledUpload, createDesktopSession } from './session.mts';
import { UNSURE, allTimeTypes, buildDay, deviceSource, markSent, markUnsure, modelUsage, planUpload } from './payload.mts';
import type { AllTime, HistoryDay, PublicModel, Sent } from './payload.mts';

const { resolveModelKey } = leaderboardModel;

const DEFAULT_INTERVAL_S = 300;
// Batch background changes within the 30-minute live activity window.
const BACKGROUND_MS = 25 * 60_000;
const MIN_SPACING_MS = 61_000;
/** Seconds between uploads a person can choose. 0 follows the service. */
const PACES = [0, 3600, 6 * 3600, 24 * 3600];
const JITTER = 0.1;
const STARTUP_SPREAD_MS = 2 * 60_000;
const RETRY_BASE_MS = 60_000;
const RETRY_MAX_MS = 6 * 60 * 60_000;
const MODEL_NAMES_MS = 24 * 60 * 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
const PUBLIC_PAGE_MS = 60_000;
/** How far a matched model's price may be from what the App charged. */
const PRICE_TOLERANCE = 0.25;

/** `account` changes when someone leaves and joins again. */
export type Membership = {
  source: string;
  account?: string;
  login: string;
  name: string;
  /** As the service has it, for all devices of the account. */
  excluded: string[];
  paused: boolean;
  sent: Sent;
  lastUploadAt: number;
  every?: number;
};

type DeviceHistory = {
  deviceId: string;
  displayName: string;
  historyAvailable: boolean;
  history: { daily?: HistoryDay[] } | null;
  periods?: { allTime?: AllTime };
};

/** What tokscale finds for a model name, with US dollars per token. */
type PriceMatch = {
  matchedKey?: string;
  pricing?: {
    inputCostPerToken?: number;
    outputCostPerToken?: number;
    cacheReadInputTokenCost?: number;
    cacheCreationInputTokenCost?: number;
  };
};

export type ServiceOptions = {
  url: string;
  fetch: typeof fetch;
  socketDirect?: () => Promise<boolean>;
  openExternal: (url: string) => Promise<unknown> | void;
  language: () => string;
  credentials: { read: () => string; write: (key: string) => void; remove: () => void };
  readState: () => Membership | null;
  writeState: (state: Membership | null) => void;
  localDeviceId: () => string;
  loadDevices: () => Promise<DeviceHistory[]>;
  lookupPrice: (model: string) => Promise<PriceMatch | null>;
  onChange?: () => void;
  now?: () => number;
  random?: () => number;
  setTimer?: (run: () => Promise<void>, ms: number) => any;
  clearTimer?: (timer: any) => void;
};

export type BoardQuery = {
  period: string; sort: string; scope?: string; offset?: number; limit?: number; refresh?: boolean; includeRank?: boolean; following?: number[];
  background?: boolean;
};
export type JoinChoice = { offered: { source: string; local: boolean }[]; excluded?: string[] };

type Account = { status?: string; reasons?: string[]; showLive: boolean };
/** A request that failed: `status` is missing when the service gave no answer. */
type Failure = { code?: string; status?: number; retryAfter?: number };

/**
 * Owns this computer's place on the community leaderboard: signing in, deciding when
 * to upload, and leaving. The upload key stays in the credential store; everything
 * else it remembers is in its own state file.
 */
export function createLeaderboardService(options: ServiceOptions) {
  const { url, credentials, onChange = () => {}, now = Date.now, random = Math.random } = options;
  const setTimer = options.setTimer || ((run, ms) => { const timer = setTimeout(run, ms); timer.unref?.(); return timer; });
  const clearTimer = options.clearTimer || clearTimeout;

  let member: Membership | null = options.readState();
  let key = credentials.read();
  let joining: AbortController | null = null;
  let account: Account | null = null;
  let error = '';
  let viewing = false;
  let dirty = true;
  let failures = 0;
  let nextAt = 0;
  // The rest of a long history and a change of devices do not wait for the chosen pace.
  let pressing = false;
  // The service is busy and asks for longer pauses than usual.
  let stretched = false;
  let timer: any = null;
  let running: Promise<void> | null = null;
  let stopped = false;
  // The other devices that upload for themselves. The service ignores what this one sends for them.
  let signedIn: string[] = [];
  let lastRelayCheck = 0;
  let handoffPending = false;
  let accountCheckPending = false;
  // An explicitly excluded device can drop out of sync before the next join attempt.
  const previewedRemotes = new Set<string>();
  // Changes with every join and leave, so an answer meant for an earlier one is dropped.
  let session = 0;
  const desktop = options.socketDirect && createDesktopSession(url, options.socketDirect);
  const replan = Symbol('upload choices changed');
  // Share only identical board reads waiting for dispatch in this event-loop turn.
  // Never join a read that may have captured a pre-removal publication.
  const queuedBoards = new Map<string, Promise<any>>();
  // The widget and Dashboard often open in succession. Keep just the most
  // recent public first page, neighbourhood and replay selection in memory.
  let reusable = new Map<string, { key: string; page: any; sent: number; expires: number }>();
  // A later page or an unranked reply can expose a publication before the edge cache expires.
  let latestVersion = 0;
  let models: { at: number; names: Map<string, string>; keys: Map<string, string> } = { at: 0, names: new Map(), keys: new Map() };

  async function call(path: string, { method = 'GET', body, authorized = true, statusOnly = false, signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS), socketRead }: {
    method?: string; body?: object; authorized?: boolean; statusOnly?: boolean; signal?: AbortSignal; socketRead?: boolean
  } = {}): Promise<any> {
    const serialized = body ? JSON.stringify(body) : undefined;
    let reply;
    const connection = key && member && !member.paused && !stopped ? desktop : undefined;
    if (connection && socketRead) {
      const owner = key;
      reply = await connection.request(key, path, signal, () => owner === key && !member?.paused && !stopped);
      if (stopped || signal.aborted) throw new Error('Leaderboard read cancelled');
    } else if (connection && member && ((path === '/v1/me' && method === 'GET') || (path === '/v1/usage' && method === 'POST'))) {
      // A handoff or change of sharing choices can happen during the handshake.
      // Check again just before sending on either transport.
      const owner = key;
      const { source, excluded } = member;
      const others = signedIn;
      const current = () => key === owner && !stopped && !signal.aborted && (!body || (
        member?.source === source && !member.paused && member.excluded === excluded && signedIn === others && !accountCheckPending));
      reply = await connection.request(key, serialized ? 'usage ' + serialized : 'me', signal, current);
      if (!reply && !current()) throw replan;
    }
    const response = reply ?? await options.fetch(url + path, {
      // This process decides when to read again; a copy kept by Chromium would mix two builds of the board.
      method, cache: 'no-store', redirect: 'error', signal,
      headers: {
        ...(authorized ? { authorization: `Bearer ${key}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {})
      },
      ...(serialized ? { body: serialized } : {})
    });
    if (response.ok) {
      // A committed change can be acknowledged even if its unused body is interrupted.
      if (statusOnly) {
        void response.body?.cancel().catch(() => {});
        return;
      }
      const payload = await response.json();
      if (payload?.version !== undefined) {
        payload.cache = { control: response.headers.get('cache-control'), age: response.headers.get('age') };
        if (payload.version > latestVersion) latestVersion = payload.version;
      }
      return payload;
    }
    const payload = (await response.json().catch(() => null)) ?? {};
    throw Object.assign(new Error(`Leaderboard ${response.status}`), {
      publication: payload.error === 'not_ranked' ? { version: payload.version, builtAt: payload.builtAt, people: payload.people } : undefined,
      code: payload.error || 'unavailable', status: response.status, retryAfter: Number(response.headers.get('retry-after')) || 0
    });
  }

  async function modelNames() {
    if (now() - models.at > MODEL_NAMES_MS || !models.names.size) {
      const names = new Map<string, string>(Object.entries((await call('/v1/model-names', { authorized: false })).names || {}));
      if (!names.size) throw Object.assign(new Error('Leaderboard model list'), { code: 'unavailable' });
      models = { at: now(), names, keys: new Map() };
    }
    return models.names;
  }

  /**
   * The service's key for each model these devices used, or ''. Tools also log internal
   * names no list has, such as gemini-4-neon-control. Those go out as the public model
   * tokscale matches them to. It only sees the name here and can guess wrong, so the
   * match counts when its price gives the cost the App already shows.
   */
  async function publicModels(rows: Array<{ days: HistoryDay[] }>): Promise<PublicModel> {
    const names = await modelNames();
    const { keys } = models;
    const isListed = (key: string) => names.has(key);
    for (const [model, [input, output, cacheRead, cacheWrite, cost]] of Object.entries(modelUsage(rows))) {
      if (keys.has(model)) continue;
      let key = resolveModelKey(model, isListed);
      if (!key && cost > 0) {
        // Rejects when tokscale knows no such model.
        const match = await options.lookupPrice(model).catch(() => null);
        // Without a price for input or output the sum is NaN, which is no match.
        const { inputCostPerToken = NaN, outputCostPerToken = NaN, cacheReadInputTokenCost, cacheCreationInputTokenCost } = match?.pricing || {};
        const expected = input * inputCostPerToken + output * outputCostPerToken
          + cacheRead * (cacheReadInputTokenCost ?? inputCostPerToken)
          + cacheWrite * (cacheCreationInputTokenCost ?? inputCostPerToken);
        if (match && Math.abs(expected / cost - 1) <= PRICE_TOLERANCE) key = resolveModelKey(match.matchedKey, isListed);
      }
      // Without one it is sent as "other" with the App's cost, and checked again with the next list.
      keys.set(model, key);
    }
    return (model) => keys.get(model) || '';
  }

  async function devices() {
    const localId = options.localDeviceId();
    const rows = await options.loadDevices();
    // The service refuses a whole upload over one day that has not begun anywhere on
    // Earth, which a device with a wrong clock can sync.
    const latest = new Date(now() + 14 * 60 * 60_000).toISOString().slice(0, 10);
    return rows.filter(row => row.historyAvailable).map(row => {
      const local = row.deviceId === localId;
      return { source: deviceSource(row.deviceId), local, name: row.displayName || row.deviceId, days: (row.history?.daily || []).filter(day => day.date <= latest), period: row.periods?.allTime };
    });
  }

  function forget() {
    desktop?.disconnect();
    reusable = new Map();
    key = '';
    account = null;
    signedIn = [];
    // The key is dead by now. One that cannot be removed gets a 401 next time and comes back here.
    try { credentials.remove(); } catch (error) { console.error('Removing the leaderboard key failed:', error); }
  }

  // Recompute on visibility changes without moving the service or retry deadline.
  function paceAt() {
    if (!member || pressing) return 0;
    const chosen = member.every ? member.lastUploadAt + member.every * 1000 : 0;
    if (viewing || failures || handoffPending) return chosen;
    return Math.max(chosen, Math.max(member.lastUploadAt, lastRelayCheck) + BACKGROUND_MS);
  }

  function schedule() {
    clearTimer(timer);
    timer = null;
    if (stopped || !key || !member || member.paused || (!dirty && !accountCheckPending)) return;
    timer = setTimer(upload, Math.max(0, nextAt - now(), paceAt() - now()));
  }

  /** Other devices know this one by its Device ID, so the service has to follow a new one. */
  async function followDeviceId() {
    const source = deviceSource(options.localDeviceId());
    if (!member || member.source === source) return;
    const startedIn = session;
    const { excluded } = member;
    const answer = await call('/v1/me', { method: 'PATCH', body: { source } });
    if (session !== startedIn || !member) return;
    // The service keeps the days under the new name, so they are not sent again.
    const own = member.sent[member.source] || {};
    // An answer from before a choice made here is too old.
    if (member.excluded === excluded) followDevices(answer);
    member = { ...member, source, sent: { ...member.sent, [source]: own } };
    options.writeState(member);
  }

  async function uploadOnce() {
    const current = member as Membership;
    const startedIn = session;
    const wasPressing = pressing;
    dirty = false;
    pressing = false;
    try {
      await followDeviceId();
      const rows = await devices();
      if (stopped) return;
      const publicModel = await publicModels(rows);
      if (stopped) return;
      const plan = planUpload({
        devices: rows.filter(({ source, local }) => !signedIn.includes(source) && (local || !current.excluded.includes(source))),
        sent: current.sent, publicModel
      });
      if (member !== current) {
        // The person paused, left out a device, renamed this one or signed in again since: start over.
        dirty = true;
        pressing ||= wasPressing;
        return;
      }
      // This plan accounts for every handoff known before dispatch. A sign-out
      // discovered while awaiting the reply must still wake the next upload.
      handoffPending = false;
      let waitMs = DEFAULT_INTERVAL_S * 1000;
      if (plan.sources.length && !accountCheckPending) {
        // If the response is lost, retry even when a day reverts to its previous figures.
        member = { ...current, sent: markSent(current.sent, plan.batch.map(change => ({ ...change, hash: UNSURE }))) };
        options.writeState(member);
        const others = signedIn;
        const result = await call('/v1/usage', { method: 'POST', body: { offset: -new Date(now()).getTimezoneOffset(), sources: plan.sources } });
        if (session !== startedIn || !member) return;
        // Days sent while a device was left out, included again, signed in or signed out may be gone,
        // so they stay unsure.
        const unchanged = member.excluded === current.excluded && signedIn === others;
        dirty ||= !unchanged;
        member = { ...member, sent: markSent(member.sent, unchanged ? plan.batch : []), lastUploadAt: now() };
        options.writeState(member);
        // So a device left out on another computer is not sent from here again.
        if (unchanged) followDevices(result);
        const interval = Number(result.nextUploadAfter) || DEFAULT_INTERVAL_S;
        stretched = interval > DEFAULT_INTERVAL_S;
        waitMs = Math.max(MIN_SPACING_MS, interval * 1000);
        if (account) account = { ...account, status: result.status };
        // The service takes a long history in several requests.
        if (plan.remaining) {
          dirty = true;
          pressing = true;
          waitMs = MIN_SPACING_MS;
        }
      } else if (signedIn.length || accountCheckPending) {
        // A conflicting answer may have excluded a device. Defer any upload
        // until we have checked, even if the last self-uploader signed out.
        if (plan.sources.length) {
          dirty = true;
          handoffPending = true;
          pressing ||= wasPressing;
        }
        // Early opens can check for new usage many times in one interval.
        // Keep one check pending in case another device signed out meanwhile.
        const checkDevicesAt = Math.max(current.lastUploadAt, lastRelayCheck) + DEFAULT_INTERVAL_S * 1000;
        if (now() < checkDevicesAt) {
          dirty = true;
          nextAt = checkDevicesAt;
          return;
        }
        // The change can be from a device that has signed out since and needs this one again.
        await readAccount(true);
        if (session !== startedIn) return;
      }
      failures = 0;
      error = '';
      nextAt = now() + waitMs * (1 + random() * JITTER);
    } catch (cause) {
      const failure = cause as Failure;
      if (session !== startedIn) return;
      dirty = true;
      pressing ||= wasPressing;
      if (cause === replan) return;
      if (cause === cancelledUpload) {
        // Local pause or proxy change. Keep the batch unconfirmed and respect
        // the normal minimum spacing without reporting a server outage.
        nextAt = now() + MIN_SPACING_MS;
        return;
      }
      if (failure.status === 401) {
        forget();
        error = 'signed_out';
        return;
      }
      failures += 1;
      const backoff = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (failures - 1));
      nextAt = now() + Math.max((failure.retryAfter || 0) * 1000, backoff * (0.5 + random() / 2));
      // Being asked to wait is normal and needs no message.
      if (failure.status !== 429) error = failure.code || 'unavailable';
    }
  }

  async function upload() {
    if (stopped || !key || !member || member.paused) return;
    running ||= uploadOnce().finally(() => {
      running = null;
      schedule();
      onChange();
    });
    await running;
  }

  function status() {
    return {
      phase: joining ? 'joining' : !member ? 'out' : key ? 'joined' : 'signed_out',
      error, id: Number.parseInt(member?.account || '', 10) || 0, login: member?.login || '', name: member?.name || '', every: member?.every || 0,
      lastUploadAt: member?.lastUploadAt || 0, status: account?.status || 'ok', reasons: account?.reasons || [],
      showLive: Boolean(account?.showLive), paused: Boolean(member?.paused), excluded: member?.excluded || []
    };
  }

  /**
   * Follows what the service says about the account's devices. One whose place changes, or that
   * signs out, is sent from the start: what this App sent for it before says nothing by then.
   */
  function followDevices({ leftOut, signedIn: others }: { leftOut: string[]; signedIn: string[] }) {
    const { excluded, sent } = member as Membership;
    const moved = [...excluded, ...leftOut].filter(id => excluded.includes(id) !== leftOut.includes(id));
    const signedOut = signedIn.some(source => !others.includes(source));
    handoffPending ||= signedOut;
    // Stays the same list while nothing changed, so an upload on its way can tell.
    if (signedOut || others.length !== signedIn.length) signedIn = others;
    const stale = [...moved, ...others];
    if (moved.length || others.some(source => sent[source])) {
      member = { ...member as Membership, excluded: moved.length ? leftOut : excluded, sent: Object.fromEntries(Object.entries(sent).filter(([source]) => !stale.includes(source))) };
      options.writeState(member);
    }
    if (!moved.length && !signedOut) return;
    dirty = true;
    pressing ||= moved.length > 0;
    schedule();
  }

  async function readAccount(relayCheck = false) {
    const startedIn = session;
    const excluded = member?.excluded;
    const current = () => session === startedIn && member && member.excluded === excluded;
    let others = signedIn;
    let me = await call('/v1/me');
    // Never undo a local choice. If ownership changed during the read, ask
    // once more instead of guessing which snapshot is newer.
    if (current() && signedIn !== others) {
      // If the reread fails, the regular timer still needs to verify ownership.
      accountCheckPending = true;
      others = signedIn;
      me = await call('/v1/me');
    }
    if (!current()) return me;
    accountCheckPending = signedIn !== others;
    if (!accountCheckPending) {
      if (relayCheck) lastRelayCheck = now();
      followDevices(me);
    }
    return me;
  }

  async function refreshAccount() {
    if (!key || !member) return status();
    const startedIn = session;
    try {
      await followDeviceId();
      if (session !== startedIn) return status();
      const me = await readAccount();
      if (session !== startedIn) return status();
      // An upload that failed keeps its message until one works.
      if (!failures) error = '';
      account = { status: me.status, reasons: me.reasons, showLive: me.showLive };
      if (member && (me.login !== member.login || me.name !== member.name)) {
        member = { ...member, login: me.login, name: me.name };
        options.writeState(member);
      }
    } catch (cause) {
      const failure = cause as Failure;
      if (session !== startedIn) return status();
      if (failure.status === 401) {
        forget();
        error = 'signed_out';
      } else error = failure.code || 'unavailable';
    }
    if (accountCheckPending) schedule();
    onChange();
    return status();
  }

  return {
    status,
    refreshAccount,

    setViewing(visible: boolean) {
      if (viewing === visible) return;
      viewing = visible;
      schedule();
    },

    /** Usage changed somewhere. Uploads now when the interval allows, else later. */
    usageChanged() {
      // Always measured again: a timer stands still while the computer sleeps.
      dirty = true;
      schedule();
    },

    /** The person is about to look at the board, so do not make them wait. */
    async uploadSoon() {
      if (!viewing || !member || member.paused || member.every || failures || stretched) return;
      nextAt = Math.min(nextAt, member.lastUploadAt + MIN_SPACING_MS);
      dirty = true;
      if (nextAt <= now()) await upload();
      else schedule();
    },

    start() {
      nextAt = now() + random() * STARTUP_SPREAD_MS;
      schedule();
    },

    disconnect() { desktop?.disconnect(); },

    stop() {
      stopped = true;
      desktop?.disconnect();
      joining?.abort();
      clearTimer(timer);
    },

    /** One public list. The view requests neighbours only if it needs them. */
    async board({ period, sort, scope = 'all', offset = 0, limit, refresh = false, includeRank = false, following = [], background = false }: BoardQuery) {
      const base = { period: String(period), sort: String(sort), ...(refresh ? { refresh: '1' } : {}) };
      const read = (path: string, query: Record<string, string>, extras = '') => {
        const address = `${path}?${new URLSearchParams({ ...base, ...query })}`;
        const pageKey = session + ':' + address;
        const request = pageKey + extras;
        const slot = query.replay ? 'replay' : query.near ? 'near'
          : query.offset === '0' && limit !== 100 ? 'home' : '';
        // Drop in-flight fills too. A read predating a refresh must not refill the new cache.
        if (refresh) reusable = new Map();
        const pages = reusable;
        const held = slot && pages.get(slot);
        const sent = now();
        if (held && held.key === pageKey && (!extras || held.page.around?.id === status().id)
          && held.page.version === latestVersion && sent >= held.sent && sent < held.expires) {
          // Pass on the original lifetime, including the first request's transit time.
          const { cache } = held.page;
          const age = Number(cache.age) + Math.ceil((sent - held.sent) / 1000);
          return Promise.resolve({ ...held.page, cache: { ...cache, age: String(age) } });
        }
        // Keep the ordinary first page shareable, including a plain retry after a failed bundle.
        const get = async (url: string, signal: AbortSignal) => {
          const shared = query.offset === '0' && !refresh && url === address;
          // A timer or a pin lookup after paint can reuse an idle upload connection.
          const page = await call(url, { authorized: false, signal, socketRead: background && !shared });
          if (!shared || !desktop || (page.version ?? 0) >= latestVersion) return page;
          const fresh = await call(url + '&refresh=1', { authorized: false, signal });
          if ((fresh.version ?? 0) < latestVersion) throw new Error('Older leaderboard version');
          return fresh;
        };
        const queued = queuedBoards.get(request);
        if (queued) return queued;
        const work = nextTurn().then(async () => {
          queuedBoards.delete(request);
          const page = await leaderboardRead.readBoard(address, extras, AbortSignal.timeout(REQUEST_TIMEOUT_MS), get);
          if (slot && !refresh && page?.version === latestVersion && Number.isSafeInteger(page.builtAt) && Array.isArray(page.rows)) {
            // Only the Worker's public ranking policy is eligible. Unknown policies bypass this cache.
            const lifetime = page.cache?.control?.match(/^public,\s*max-age=(\d+)(?:,\s*stale-if-error=0)?$/i);
            const age = Number(page.cache?.age);
            if (lifetime && age >= 0) {
              const expires = Math.min(Math.min(page.builtAt, sent) + PUBLIC_PAGE_MS, sent + (Number(lifetime[1]) - age) * 1000);
              if (expires > now()) pages.set(slot, { key: pageKey, page, sent, expires });
            }
          }
          return page;
        });
        queuedBoards.set(request, work);
        return work;
      };
      if (scope === 'replay') return read('/v1/people', { ids: following.join(','), replay: '1' });
      if (scope === 'following') return read('/v1/people', { ids: following.join(',') });
      if (scope === 'near') {
        const id = key && status().id;
        if (!id) return { rows: [] };
        return read('/v1/board', { near: String(id) }).catch(error => {
          const { publication } = error;
          if (error.status === 404 && Number.isSafeInteger(publication?.version) && publication.version >= 0) {
            latestVersion = Math.max(latestVersion, publication.version);
            return { ...publication, rows: [] };
          }
          throw error;
        });
      }
      const id = includeRank && key && status().id;
      const extras = (id ? `&around=${id}` : '') + (limit === 100 ? '&limit=100' : '');
      return read('/v1/board', { offset: String(offset) }, extras);
    },

    person(id: number, refresh = false) {
      const path = `/v1/profiles/${id}${refresh ? '?refresh=1' : ''}`;
      return call(path, { authorized: false });
    },

    /** Exactly what joining would send for each device, for the person to check first. */
    async preview() {
      const rows = await devices();
      // Every sign-in shares this computer. Only signed-in members can
      // manage other devices while its local history is still loading.
      if (!(key && member) && !rows.some(row => row.local)) return [];
      const publicModel = await publicModels(rows);
      const { names } = models;
      return rows.map(({ source, local, name, days, period }) => {
        if (!local && !(key && member)) previewedRemotes.add(source);
        const built = days.map(day => buildDay(day, publicModel)).filter(day => Object.keys(day.tools).length);
        // Reuse the redacted upload rows for every selectable day. Only public
        // model labels belong in the preview, once per key rather than per day.
        const keys = new Set(built.flatMap(day => Object.keys(day.models)));
        // Sum the same redacted rows used by the daily breakdown and upload.
        let tokens = 0;
        let micros = 0;
        for (const day of built) for (const row of Object.values(day.tools)) {
          tokens += row[0];
          micros += row[5];
        }
        return {
          source, local, name, ...allTimeTypes(period, built), included: local || !member?.excluded.includes(source),
          tokens, cost: micros / 1e6,
          daily: built, modelNames: Object.fromEntries([...keys].map(key => [key, names.get(key) || key]))
        };
      });
    },

    async join({ offered, excluded = [] }: JoinChoice) {
      if (joining || (key && member)) return status();
      // The widget and Dashboard can be showing different previews. Check the one submitted.
      const shown = new Map(offered.map(row => [row.source, row.local]));
      // Not the one of an earlier membership: another computer can use that Device ID by now.
      const source = deviceSource(options.localDeviceId());
      // A device left out before stays out when it was not there to choose.
      const include = (member?.excluded || []).filter(id => shown.has(id) && !excluded.includes(id));
      joining = new AbortController();
      const { signal } = joining;
      error = '';
      onChange();
      const checkDevices = async () => {
        const current = await devices();
        if (shown.get(source) !== true || source !== deviceSource(options.localDeviceId()) || current.length !== shown.size
          || current.some(row => shown.get(row.source) !== row.local)
          || excluded.some(id => id === source || (!shown.has(id) && !previewedRemotes.has(id)))) {
          throw Object.assign(new Error('Leaderboard devices changed'), { code: 'devices_changed' });
        }
      };
      try {
        const { key: next, account: joined } = await signIn({
          url, source, leaveOut: excluded, include, fetch: options.fetch, openExternal: options.openExternal,
          language: options.language(), signal, checkDevices
        });
        // Another GitHub account, or one joined anew, holds nothing from this App.
        const known = member?.account === joined ? member : null;
        const stillOut = new Set([...(known?.excluded || []), ...excluded].filter(id => !include.includes(id)));
        const joinedAs: Membership = { source, account: joined, login: '', name: '', excluded: [...stillOut], paused: false, sent: markUnsure(known?.sent || {}), lastUploadAt: 0, every: member?.every || 0 };
        // First, so a key can never be found next to someone else's choices. One is still there
        // when only the state file was lost.
        if (key) credentials.remove();
        options.writeState(joinedAs);
        credentials.write(next);
        desktop?.disconnect();
        session += 1;
        key = next;
        member = joinedAs;
        lastRelayCheck = 0;
        handoffPending = false;
        accountCheckPending = false;
        previewedRemotes.clear();
        failures = 0;
        nextAt = 0;
        dirty = true;
      } catch (cause) {
        const { code = '' } = cause as Failure;
        if (code === 'devices_changed') throw cause;
        if (!signal.aborted) error = ['timeout', 'rejected'].includes(code) ? code : 'unavailable';
      } finally {
        joining = null;
        if (!key || !member) onChange();
      }
      if (key) await refreshAccount();
      schedule();
      return status();
    },

    cancelJoin() { joining?.abort(); },

    async setDeviceIncluded(source: string, included: boolean) {
      const startedIn = session;
      // Leaving a device out also ends the uploads it makes itself, or another device makes for it.
      const answer = await call('/v1/me', { method: 'PATCH', body: { [included ? 'include' : 'leaveOut']: [source] } });
      if (session === startedIn && member) followDevices(answer);
      return status();
    },

    setPaused(paused: boolean) {
      if (!member) return status();
      if (paused) desktop?.disconnect();
      member = { ...member, paused };
      options.writeState(member);
      dirty = true;
      schedule();
      return status();
    },

    /** `every` is one of PACES. */
    setPace(every: number) {
      if (!member || !PACES.includes(every)) return status();
      member = { ...member, every };
      options.writeState(member);
      schedule();
      return status();
    },

    async setShowLive(showLive: boolean) {
      const startedIn = session;
      await call('/v1/me', { method: 'PATCH', body: { showLive }, statusOnly: true });
      if (session === startedIn) account = { ...account, showLive };
      onChange();
      return status();
    },

    /**
     * Ends this computer's sign-in only. What it uploaded stays, and so do the choices made here,
     * for signing in again.
     */
    async signOut() {
      const startedIn = session;
      try {
        await call('/v1/token', { method: 'DELETE', statusOnly: true });
      } catch (cause) {
        if ((cause as Failure).status !== 401) throw cause;
      }
      if (session !== startedIn) return status();
      session += 1;
      forget();
      error = '';
      schedule();
      onChange();
      return status();
    },

    /** Deletes everything the service holds. Local state goes only once that worked. */
    async leave() {
      const startedIn = session;
      try {
        await call('/v1/me', { method: 'DELETE', statusOnly: true });
      } catch (cause) {
        if ((cause as Failure).status !== 401) throw cause;
        if (session !== startedIn) return status();
        // The key stopped working, so nothing was deleted. Signing in again makes that possible.
        session += 1;
        forget();
        error = 'signed_out';
        onChange();
        return status();
      }
      // The person has joined again since, and that membership still exists.
      if (session !== startedIn) return status();
      session += 1;
      forget();
      member = null;
      error = '';
      options.writeState(null);
      schedule();
      onChange();
      return status();
    }
  };
}
