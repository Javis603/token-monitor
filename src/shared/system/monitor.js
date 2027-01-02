// @ts-check
'use strict';
const storage = require('./storage');
const { reading } = require('./readings');
const { createSampler } = require('./sampler');

/** @typedef {{deviceId:string,url?:string|null,secret?:string,share:boolean}} Config */
/** @typedef {ReturnType<typeof createSampler>} SyncSampler */
/** @typedef {ReturnType<SyncSampler['rank']>} Ranking */
// The desktop runs its sampler in a worker, so each call may return a promise.
  /** @typedef {{sample(now?:number,needIo?:boolean):ReturnType<SyncSampler['sample']>|Promise<ReturnType<SyncSampler['sample']>>,
 *   rank():Ranking|Promise<Ranking>, stopRanking():void, close():void}} Sampler */
// A Hub that reports no recent fleet reader receives readings this often.
const UNWATCHED_PUBLISH_MS = 30000;
/** @param {()=>Config} config @param {typeof fetch} [transport] @param {()=>Sampler} [factory] @param {()=>import('./readings').DeviceSummary|null|undefined} [readInfo] */
function createMonitor(config, transport = fetch, factory = createSampler, readInfo) {
  /** @type {Sampler|undefined} */
  let sampler;
  /** @type {Ranking} */
  let top = {};
  /** @type {Promise<void>|undefined} */
  let sampling;
  /** @type {Promise<void>|undefined} */
  let ranked;
  /** @type {Array<ReturnType<SyncSampler['sample']> & {deviceId:string, at:number}>} */
  let history = [];
  /** @type {Array<NonNullable<ReturnType<typeof reading>> & {at:number}>} */
  let remote = [];
  let lastSample = -Infinity, lastRank = -Infinity, lastGet = -Infinity, lastPut = -Infinity;
  let lastIoDemand = -Infinity, lastSampleHadIo = false;
  let ranking = false, fresh = false, generation = 0;
  // Hubs without the watched field keep the 10 s cadence.
  let unwatched = false;
  const failures = new Set();
  /** @type {NodeJS.Timeout|undefined} */
  let timer;
  /** @type {(Config & {pending:Map<string,AbortController>})|undefined} */
  let active;
  function cancelRequests() {
    active?.pending.forEach(request => request.abort());
  }
  function context() {
    const c = config();
    if (!active || c.url !== active.url || c.secret !== active.secret || c.deviceId !== active.deviceId) {
      cancelRequests();
      // A private copy: consent changes below update it in place.
      active = {...c, pending:new Map()};
      generation++;
      remote = []; history = []; failures.clear();
      lastGet = lastPut = lastSample = lastIoDemand = -Infinity;
      unwatched = false;
    } else if (c.share !== active.share) {
      // A PUT may still be waiting for the desktop proxy. Revocation leaves
      // fleet reads and local sampling alone.
      active.pending.get('PUT')?.abort();
      active.pending.delete('PUT');
      active.share = c.share;
      failures.delete('PUT');
      lastPut = -Infinity;
      unwatched = false;
    }
    return active;
  }
  /** @param {ReturnType<typeof context>} c @param {'GET'|'PUT'} method @param {object} [body] */
  async function exchange(c, method, body) {
    if (!c.url || !c.secret || c.pending.has(method)) return;
    const request = new AbortController();
    c.pending.set(method, request);
    try {
      const response = await transport(c.url.replace(/\/$/,'')+'/api/system', {
        method, redirect:'error', signal:AbortSignal.any([request.signal, AbortSignal.timeout(4500)]),
        headers:{authorization:'Bearer '+c.secret,'content-type':'application/json'},
        body:body && JSON.stringify(body)
      });
      if (!response.ok) throw Error('system sync unavailable');
      const data = await response.json();
      if (request.signal.aborted) return;
      if (method === 'PUT') unwatched = data.watched === false;
      if (method === 'GET') {
        if (!Array.isArray(data.devices)) throw Error('invalid readings');
        const now = Date.now();
        remote = [];
        for (const row of data.devices.slice(0,128)) {
          const safe = reading(row);
          if (safe && safe.deviceId !== c.deviceId && Number.isFinite(row.ageMs) && row.ageMs >= 0 && row.ageMs < 45000) {
            remote.push({...safe,at:now-row.ageMs});
          }
        }
      }
      failures.delete(method);
    } catch {
      if (!request.signal.aborted) failures.add(method);
    } finally {
      if (c.pending.get(method) === request) c.pending.delete(method);
    }
  }
  /** @param {Config} c @param {boolean} needIo */
  async function take(c, needIo) {
    lastSample = performance.now();
    try {
      sampler ??= factory();
      const row = await sampler.sample(undefined, needIo);
      // A Hub or device change while sampling starts a new history.
      if (active !== c) return;
      history.push({...row,deviceId:c.deviceId,at:Date.now()});
      if (history.length > 900) history.shift();
      fresh = true;
    } catch {
      // A failed sampler is replaced on the next reading, and until then no
      // surface or Hub receives the previous reading as a current one.
      fresh = false;
      sampler?.close();
      sampler = undefined;
    }
  }
  // Concurrent surfaces share one reading in flight.
  /** @param {Config} c @param {boolean} needIo */
  async function sample(c, needIo) {
    if (needIo) lastIoDemand = performance.now();
    // Wait for the in-flight reading before deciding if it serves this request.
    const inFlight = sampling;
    if (inFlight) await inFlight;
    if (active !== c) return;
    const now = performance.now();
    // A scope change clears lastSample while the old reading is in flight.
    const due = lastSample === -Infinity || (!inFlight && now-lastSample >= 850);
    const upgrade = needIo && fresh && !lastSampleHadIo;
    if (!sampling && (due || upgrade)) {
      // Carry demand across staggered one-second polls so a CPU-only surface
      // can take the next shared sample without skipping a full reader's I/O.
      lastSampleHadIo = needIo || now-lastIoDemand < 2000;
      sampling = take(c, lastSampleHadIo).finally(() => { sampling = undefined; });
    }
    await sampling;
    return active === c && fresh ? history.at(-1) : undefined;
  }
  async function rankNow() {
    // A ranking that fails or returns after stopRanking() leaves no ranking,
    // so the Dashboard keeps its process table instead of reading a stale one.
    try {
      const next = await /** @type {Sampler} */ (sampler).rank();
      if (ranking) top = next;
    } catch { top = {}; }
  }
  async function publish() {
    const c = context();
    if (!c.share || !c.secret || !c.url || performance.now()-lastPut < (unwatched ? UNWATCHED_PUBLISH_MS-500 : 9500)) return;
    lastPut = performance.now();
    const row = await sample(c, true);
    const info = readInfo?.();
    const safe = row && reading({...row,storage:storage.current(),...(info ? {info} : {})});
    // Settings saved while sampling may have changed the Hub or device.
    if (safe && context() === c && c.share) void exchange(c,'PUT',safe);
  }
  // The timer runs whenever the app does: a saved consent becomes active again
  // when its Hub is reconnected, which no monitor preference change reports.
  function configure() {
    clearInterval(timer);
    void publish();
    timer = setInterval(() => void publish(),10000);
    timer.unref();
  }
  function stopRanking() {
    if (!ranking) return;
    ranking = false; top = {}; lastRank = -Infinity;
    sampler?.stopRanking();
  }
  return {configure,stopRanking,
    currentGeneration() {
      context();
      return generation;
    },
    async snapshot(rank = false, fleet = false, since = 0, needIo = true) {
      const c = context();
      const requestedAt = performance.now();
      if (fleet && requestedAt-lastGet >= 4900 && c.secret && c.url) {
        lastGet = requestedAt;
        void exchange(c,'GET');
      }
      const local = await sample(c, needIo);
      if (active !== c || (!local && !fleet)) throw Error('system reading unavailable');
      const now = performance.now();
      if (rank && local && sampler && !ranked && now-lastRank >= 2850) {
        ranking = true; lastRank = now;
        ranked = rankNow().finally(() => { ranked = undefined; });
      }
      // A process table read after this matches the ranking it returns.
      if (rank && local) await ranked;
      if (active !== c) throw Error('system reading unavailable');
      return {local:local ?? null, localDeviceId:c.deviceId, history:history.filter(r=>r.at>since && r.at>Date.now()-900000),
        remote:fleet ? remote.filter(r=>Date.now()-r.at<45000) : [], top:rank && local ? top : {},
        generation, failed:failures.size > 0};
    },
    close(){ clearInterval(timer); cancelRequests(); active = undefined; sampler?.close(); sampler = undefined; }
  };
}
module.exports = {createMonitor,UNWATCHED_PUBLISH_MS};
