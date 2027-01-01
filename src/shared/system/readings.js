// @ts-check
'use strict';

const metrics = /** @type {const} */ (['cpu','ram','gpu','rx','tx','read','write','total']);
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
  // Only aggregate capacity crosses the Hub boundary, never paths or volume names.
  if (obj.storage == null) return { deviceId, ...values };
  if (typeof obj.storage !== 'object') return null;
  const {total,free} = /** @type {Record<string,unknown>} */ (obj.storage);
  if (typeof total !== 'number' || !Number.isSafeInteger(total) || total <= 0 ||
      typeof free !== 'number' || !Number.isSafeInteger(free) || free < 0 || free > total) return null;
  return { deviceId, ...values, storage:{total,free} };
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
