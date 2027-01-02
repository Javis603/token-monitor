// @ts-check
'use strict';

const metrics = /** @type {const} */ (['cpu','ram','gpu','rx','tx','read','write','total']);
/** @typedef {{system?:string, arch?:string, cpu?:string, gpu?:string, threads?:number, uptime?:number}} DeviceSummary */
/** @param {unknown} value @param {number} max */
function safeText(value, max) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max || /[\r\n]/.test(trimmed)) return null;
  return trimmed;
}
/** @param {unknown} input @returns {DeviceSummary | null | undefined} */
function safeInfo(input) {
  if (input == null) return undefined;
  if (typeof input !== 'object' || Array.isArray(input)) return null;
  const obj = /** @type {Record<string, unknown>} */ (input);
  /** @type {DeviceSummary} */
  const out = {};
  for (const [key, max] of /** @type {const} */ ([['system', 120], ['arch', 32], ['cpu', 120], ['gpu', 120]])) {
    if (obj[key] == null) continue;
    const text = safeText(obj[key], max);
    if (!text) return null;
    out[key] = text;
  }
  if (obj.threads != null) {
    if (typeof obj.threads !== 'number' || !Number.isSafeInteger(obj.threads) || obj.threads < 1 || obj.threads > 4096) return null;
    out.threads = obj.threads;
  }
  if (obj.uptime != null) {
    if (typeof obj.uptime !== 'number' || !Number.isFinite(obj.uptime) || obj.uptime < 0 || obj.uptime > 1e10) return null;
    out.uptime = Math.floor(obj.uptime);
  }
  return Object.keys(out).length ? out : undefined;
}
/** @param {unknown} input */
function reading(input) {
  if (!input || typeof input !== 'object') return null;
  const obj = /** @type {Record<string, unknown>} */ (input);
  const {deviceId} = obj;
  if (typeof deviceId !== 'string' || !deviceId.trim() || deviceId.length > 200 || /[\r\n]/.test(deviceId)) return null;
  /** @type {Record<string, number|null>} */
  const values = {};
  for (const key of metrics) {
    const n = obj[key];
    const max = key === 'gpu' || key === 'cpu' ? 100 : Number.MAX_SAFE_INTEGER;
    if (n != null && (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > max)) return null;
    values[key] = n ?? null;
  }
  if (!values.total || values.ram == null || values.ram > values.total) return null;
  const info = safeInfo(obj.info);
  if (info === null) return null;
  // Only aggregate capacity crosses the Hub boundary, never paths or volume names.
  let storage;
  if (obj.storage != null) {
    if (typeof obj.storage !== 'object') return null;
    const {total,free} = /** @type {Record<string,unknown>} */ (obj.storage);
    if (typeof total !== 'number' || !Number.isSafeInteger(total) || total <= 0 ||
        typeof free !== 'number' || !Number.isSafeInteger(free) || free < 0 || free > total) return null;
    storage = {total,free};
  }
  return {
    deviceId,
    ...values,
    ...(storage ? {storage} : {}),
    ...(info ? {info} : {})
  };
}

// Per Hub instance, independent of accounting, durable storage and public stats.
// Publishers slow down while no client has read the list for this long.
const WATCH_MS = 15000;
function createReadings() {
  const live = new Map();
  let viewed = -Infinity;
  return {
    /** @param {unknown} input */
    put(input, now = Date.now()) {
      const row = reading(input);
      if (!row) return false;
      live.delete(row.deviceId);
      if (live.size >= 128) live.delete(live.keys().next().value);
      live.set(row.deviceId, {...row, at:now});
      return true;
    },
    watched(now = Date.now()) { return now - viewed < WATCH_MS; },
    list(now = Date.now()) {
      viewed = now;
      for (const [id,row] of live) if (now-row.at >= 45000) live.delete(id);
      return [...live.values()].map(({at,...data}) => ({...data, ageMs:Math.max(0,now-at)}));
    }
  };
}
module.exports = { reading, createReadings };
