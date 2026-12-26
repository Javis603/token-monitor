import leaderboardModel from '../../shared/leaderboardModel.js';
import { signIn } from './login.mts';
import { UNSURE, allTimeTypes, buildDay, deviceSource, markSent, markUnsure, modelUsage, planUpload } from './payload.mts';
import type { AllTime, Day, HistoryDay, PublicModel, Sent } from './payload.mts';

const { resolveModelKey } = leaderboardModel;

const DEFAULT_INTERVAL_S = 300;
const MIN_SPACING_MS = 61_000;
/** Seconds between uploads a person can choose. 0 follows the service. */
const PACES = [0, 3600, 6 * 3600, 24 * 3600];
const JITTER = 0.1;
const STARTUP_SPREAD_MS = 2 * 60_000;
const RETRY_BASE_MS = 60_000;
const RETRY_MAX_MS = 6 * 60 * 60_000;
const MODEL_NAMES_MS = 24 * 60 * 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
/** How far a matched model's price may be from what the App charged. */
const PRICE_TOLERANCE = 0.25;

/** `account` changes when someone leaves and joins again. */
export type Membership = {
  source: string;
  account?: string;
  login: string;
  name: string;
  since: string;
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

export type BoardQuery = { period: string; sort: string; scope?: string; offset?: number; refresh?: boolean; following?: number[] };
export type JoinChoice = { includePast?: boolean; excluded?: string[] };

type Account = { status: string; reasons: string[]; showLive: boolean; starts: Record<string, string> };
/** A request that failed: `status` is missing when the service gave no answer. */
type Failure = { code?: string; status?: number; retryAfter?: number };

function localDate(time: number): string {
  const date = new Date(time);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(part => String(part).padStart(2, '0')).join('-');
}

const dayTokens = (day: Pick<Day, 'tools'>) => Object.values(day.tools).reduce((sum, row) => sum + row[0], 0);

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
  // The devices the person could choose from before joining.
  let offered: string[] = [];
  // Changes with every join and leave, so an answer meant for an earlier one is dropped.
  let session = 0;
  let models: { at: number; names: Map<string, string>; keys: Map<string, string> } = { at: 0, names: new Map(), keys: new Map() };

  async function call(path: string, { method = 'GET', body, authorized = true }: { method?: string; body?: object; authorized?: boolean } = {}): Promise<any> {
    const response = await options.fetch(url + path, {
      // This process decides when to read again; a copy kept by Chromium would mix two builds of the board.
      method, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        ...(authorized ? { authorization: `Bearer ${key}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {})
      },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    const payload = await response.json().catch(() => ({}));
    if (response.ok) return payload;
    throw Object.assign(new Error(`Leaderboard ${response.status}`), {
      code: payload.error || 'unavailable', status: response.status, retryAfter: Number(response.headers.get('retry-after')) || 0
    });
  }

  async function readAccount() {
    const me = await call('/v1/me');
    // Only an explicit map can tell us there are no start dates to enforce.
    const starts = me.starts;
    if (!starts || typeof starts !== 'object' || Array.isArray(starts)
        || Object.entries(starts).some(([id, date]) => !/^[a-f0-9]{32}$/.test(id)
          || typeof date !== 'string' || !/^20\d{2}-\d{2}-\d{2}$/.test(date)
          || Number.isNaN(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date)) {
      throw new Error('Invalid leaderboard start dates');
    }
    return me;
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
    key = '';
    account = null;
    signedIn = [];
    // The key is dead by now. One that cannot be removed gets a 401 next time and comes back here.
    try { credentials.remove(); } catch (error) { console.error('Removing the leaderboard key failed:', error); }
  }

  /** When the pace this person chose allows the next upload. */
  const paceAt = () => (member?.every && !pressing ? member.lastUploadAt + member.every * 1000 : 0);

  function schedule() {
    clearTimer(timer);
    timer = null;
    if (stopped || !key || !member || member.paused || !dirty) return;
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
      const publicModel = await publicModels(rows);
      const planWith = (starts: Record<string, string>) => planUpload({
        devices: rows.filter(row => !signedIn.includes(row.source)).map(row => ({ ...row, included: row.local || !current.excluded.includes(row.source) })),
        sent: current.sent, since: current.since, starts, publicModel
      });
      const initial = planWith({ [current.source]: current.since });
      // A device can sign in, limit its history and sign out between two
      // uploads. Check just before relaying, even when we know its old limit.
      const relays = initial.sources.filter(({ id }) => id !== current.source);
      // With nothing to send, check whether a device now needs a relay again.
      const check = relays.length || (!initial.sources.length && signedIn.length);
      const previous = signedIn;
      const me = check && member === current ? await readAccount() : null;
      if (session !== startedIn || !key || stopped) return;
      if (me && member === current) {
        followDevices(me);
        if (account) account.starts = me.starts;
      }
      if (member !== current) {
        // The person paused, left out a device, renamed this one or signed in again since: start over.
        dirty = true;
        pressing ||= wasPressing;
        return;
      }
      const restricted = me && (previous !== signedIn || relays.some(({ id }) => me.starts[id]));
      const plan = restricted && relays.length ? planWith(me.starts) : initial;
      let waitMs = DEFAULT_INTERVAL_S * 1000;
      if (plan.sources.length) {
        // The answer can get lost after the service stored the days. They can still be withdrawn then.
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
      }
      failures = 0;
      error = '';
      nextAt = now() + waitMs * (1 + random() * JITTER);
    } catch (cause) {
      const failure = cause as Failure;
      if (session !== startedIn) return;
      dirty = true;
      pressing ||= wasPressing;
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

  function rememberedStart() {
    if (member?.account && member.since && member.source === deviceSource(options.localDeviceId())) {
      return { account: member.account, since: member.since };
    }
  }

  function status() {
    return {
      phase: joining ? 'joining' : !member ? 'out' : key ? 'joined' : 'signed_out',
      error, id: Number.parseInt(member?.account || '', 10) || 0, login: member?.login || '', name: member?.name || '', since: (key ? member : rememberedStart())?.since || '', every: member?.every || 0,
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

  async function refreshAccount() {
    if (!key || !member) return status();
    const startedIn = session;
    try {
      await followDeviceId();
      const excluded = member?.excluded;
      const me = await readAccount();
      if (session !== startedIn) return status();
      // An upload that failed keeps its message until one works.
      if (!failures) error = '';
      account = { status: me.status, reasons: me.reasons, showLive: me.showLive, starts: me.starts };
      // Another device may have left one out. An answer from before a choice made here is too old.
      if (member?.excluded === excluded) followDevices(me);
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
    onChange();
    return status();
  }

  return {
    status,
    refreshAccount,

    /** Usage changed somewhere. Uploads now when the interval allows, else later. */
    usageChanged() {
      // Always measured again: a timer stands still while the computer sleeps.
      dirty = true;
      schedule();
    },

    /** The person is about to look at the board, so do not make them wait. */
    async uploadSoon() {
      if (!member || member.paused || member.every || failures || stretched) return;
      nextAt = Math.min(nextAt, member.lastUploadAt + MIN_SPACING_MS);
      dirty = true;
      if (nextAt <= now()) await upload();
      else schedule();
    },

    start() {
      nextAt = now() + random() * STARTUP_SPREAD_MS;
      schedule();
    },

    stop() {
      stopped = true;
      joining?.abort();
      clearTimer(timer);
    },

    /**
     * One page of the public board. The first page also carries this person's own
     * row with its neighbours, once they are ranked.
     */
    async board({ period, sort, scope = 'all', offset = 0, refresh = false, following = [] }: BoardQuery) {
      const base = { period: String(period), sort: String(sort), ...(refresh ? { refresh: '1' } : {}) };
      const read = (path: string, query: Record<string, string>) =>
        call(`${path}?${new URLSearchParams({ ...base, ...query })}`, { authorized: false });
      const login = key && member?.login;
      const list = (query: Record<string, string> = {}) => read('/v1/board', { offset: String(offset), ...query });
      const place = (query: Record<string, string> = {}) => read('/v1/board', { near: login || '', ...query })
        .catch(error => { if (error.status === 404) return null; throw error; });
      const near = login && !offset ? place() : null;
      let [page, mine] = await Promise.all([
        scope === 'near' ? near : scope === 'following' ? read('/v1/people', { ids: following.join(',') }) : list(),
        near
      ]);
      // Pages and neighbourhoods have separate cache entries. A removal
      // can change their version even when the build time is identical.
      if (scope === 'all' && page && mine && page.version !== mine.version) {
        if (page.version < mine.version) page = await list({ refresh: '1' });
        else mine = await place({ refresh: '1' });
        if (mine && page.version !== mine.version) mine = null;
      }
      return { version: page?.version, builtAt: page?.builtAt || mine?.builtAt || 0, rows: page?.rows || [], people: page?.people || mine?.people || 0, tokens: page?.tokens || 0, cost: page?.cost || 0, near: mine?.rows || [] };
    },

    person: (login: string) => call(`/v1/people/${encodeURIComponent(login)}`, { authorized: false }),

    /** Before sign-in, account restrictions can only narrow the range shown here. */
    async preview() {
      const rows = await devices();
      offered = rows.map(row => row.source);
      const publicModel = await publicModels(rows);
      const { names } = models;
      // What counts when past usage is left out. Signing in again keeps the first start date.
      const from = rememberedStart()?.since || localDate(now());
      return rows.map(({ source, local, name, days: history, period }) => {
        const own = key ? member?.since || '' : '';
        const device = account?.starts[source] || '';
        const start = own > device ? own : device;
        const days = start ? history.filter(day => day.date >= start) : history;
        const built = days.map(day => buildDay(day, publicModel)).filter(day => Object.keys(day.tools).length);
        const latest = built.at(-1);
        // The App's own figures. The board prices the same tokens from the public list.
        const cost = (day: HistoryDay) => Object.values(day.perClient || {}).reduce((sum, row) => sum + (Number(row.cost) || 0), 0);
        const sum = <Row,>(list: Row[], value: (row: Row) => number) => list.reduce((total, row) => total + value(row), 0);
        return {
          source, local, name, ...(!start && allTimeTypes(period, built)), included: local || !member?.excluded.includes(source),
          days: built.length, firstDate: built[0]?.date || '',
          tokens: sum(built, dayTokens), cost: sum(days, cost),
          withoutPast: { tokens: sum(built.filter(day => day.date >= from), dayTokens), cost: sum(days.filter(day => day.date >= from), cost) },
          latest: latest ? { date: latest.date, exact: latest,
            tools: Object.entries(latest.tools).map(([tool, row]) => ({ name: tool, tokens: row[0], cost: row[5] / 1e6 })),
            models: Object.entries(latest.models).map(([model, row]) => ({ name: names.get(model) || model, tokens: row[0], cost: row[5] / 1e6 })) } : null
        };
      });
    },

    async join({ includePast = true, excluded = [] }: JoinChoice = {}) {
      if (joining || (key && member)) return status();
      joining = new AbortController();
      error = '';
      onChange();
      // Not the one of an earlier membership: another computer can use that Device ID by now.
      const source = deviceSource(options.localDeviceId());
      // A device left out before stays out when it was not there to choose.
      const include = (member?.excluded || []).filter(id => offered.includes(id) && !excluded.includes(id));
      const today = localDate(now());
      try {
        const resume = includePast ? undefined : rememberedStart();
        const { key: next, account: joined, since } = await signIn({ url, source, since: includePast ? '' : today, resume, leaveOut: excluded, include, fetch: options.fetch, openExternal: options.openExternal, language: options.language(), signal: joining.signal });
        // Another GitHub account, or one joined anew, holds nothing from this App.
        const known = member?.account === joined ? member : null;
        const stillOut = new Set([...(known?.excluded || []), ...excluded].filter(id => !include.includes(id)));
        const joinedAs: Membership = { source, account: joined, login: '', name: '', since, excluded: [...stillOut], paused: false, sent: markUnsure(known?.sent || {}), lastUploadAt: 0, every: member?.every || 0 };
        // First, so a key can never be found next to someone else's choices. One is still there
        // when only the state file was lost.
        if (key) credentials.remove();
        options.writeState(joinedAs);
        credentials.write(next);
        session += 1;
        key = next;
        member = joinedAs;
        failures = 0;
        nextAt = 0;
        dirty = true;
      } catch (cause) {
        const { code = '' } = cause as Failure;
        if (code !== 'cancelled') error = ['timeout', 'rejected'].includes(code) ? code : 'unavailable';
      } finally {
        joining = null;
      }
      if (key) await refreshAccount();
      onChange();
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
      await call('/v1/me', { method: 'PATCH', body: { showLive } });
      if (session === startedIn && account) account = { ...account, showLive };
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
        await call('/v1/token', { method: 'DELETE' });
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
        await call('/v1/me', { method: 'DELETE' });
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
