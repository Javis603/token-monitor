// @ts-check
'use strict';
const { reading } = require('./readings');
const { createSampler } = require('./sampler');

/** @typedef {{deviceId:string,url?:string|null,secret?:string,share:boolean}} Config */
/** @param {()=>Config} config @param {typeof fetch} transport */
function createMonitor(config, transport = fetch, factory = createSampler) {
  /** @type {ReturnType<typeof createSampler>|undefined} */
  let sampler;
  /** @type {ReturnType<ReturnType<typeof createSampler>['rank']>} */
  let top = {};
  /** @type {Array<Record<string,any>>} */
  let history = [];
  /** @type {Array<Record<string,any>>} */
  let remote = [];
  let lastSample = -Infinity, lastRank = -Infinity, lastGet = -Infinity, lastPut = -Infinity;
  let ranking = false, generation = 0;
  const failures = new Set();
  /** @type {NodeJS.Timeout|undefined} */
  let timer;
  /** @type {Config|undefined} */
  let active;
  const pending = new Set();
  function context() {
    const c = config();
    if (!active || c.url !== active.url || c.secret !== active.secret || c.deviceId !== active.deviceId || c.share !== active.share) {
      active = c;
      generation++;
      remote = []; history = []; failures.clear();
      lastGet = lastPut = lastSample = -Infinity;
    }
    return active;
  }
  /** @param {Config} c @param {'GET'|'PUT'} method @param {object} [body] */
  async function exchange(c, method, body) {
    if (!c.url || !c.secret || pending.has(method)) return;
    pending.add(method);
    try {
      const response = await transport(c.url.replace(/\/$/,'')+'/api/system', {
        method, redirect:'error', signal:AbortSignal.timeout(4500),
        headers:{authorization:'Bearer '+c.secret,'content-type':'application/json'},
        body:body && JSON.stringify(body)
      });
      if (!response.ok) throw Error('system sync unavailable');
      const data = await response.json();
      if (active !== c) return;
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
    } catch { if (active === c) failures.add(method); }
    finally { pending.delete(method); }
  }
  function sample(c = context()) {
    const now = performance.now();
    if (now-lastSample >= 850) {
      sampler ??= factory();
      const row = sampler.sample(now);
      lastSample = now;
      history.push({...row,deviceId:c.deviceId,at:Date.now()});
      if (history.length > 900) history.shift();
    }
    return history.at(-1);
  }
  function publish() {
    const c = context();
    if (!c.share || !c.secret || !c.url || performance.now()-lastPut < 9500) return;
    lastPut = performance.now();
    try {
      const safe = reading(sample(c));
      if (safe) void exchange(c,'PUT',safe);
    } catch { failures.add('PUT'); }
  }
  // The timer runs whenever the app does: a saved consent becomes active again
  // when its Hub is reconnected, which no monitor preference change reports.
  function configure() {
    clearInterval(timer);
    publish();
    timer = setInterval(publish,10000);
    timer.unref();
  }
  function stopRanking() {
    if (!ranking) return;
    ranking = false; top = {}; lastRank = -Infinity;
    sampler?.stopRanking();
  }
  return {configure,stopRanking,
    processList:()=>sampler?.processList() || [],
    snapshot(rank = false, fleet = false, since = 0) {
      const c = context();
      const local = sample(c);
      const now = performance.now();
      if (rank && sampler && now-lastRank >= 2850) {
        ranking = true;
        top = sampler.rank(now); lastRank = now;
      }
      if (fleet && now-lastGet >= 4900 && c.secret && c.url) {
        lastGet = now;
        void exchange(c,'GET');
      }
      return {local, history:history.filter(r=>r.at>since && r.at>Date.now()-900000),
        remote:fleet ? remote.filter(r=>Date.now()-r.at<45000) : [], top:rank ? top : {},
        generation, failed:failures.size > 0, connected:Boolean(c.url && c.secret),share:c.share};
    },
    close(){ clearInterval(timer); active = undefined; sampler?.close(); sampler = undefined; }
  };
}
module.exports = {createMonitor};
