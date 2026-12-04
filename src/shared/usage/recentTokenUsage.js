// @ts-check
'use strict';

const { normalizeClientName } = require('../usage');
const { hasDisjointReasoning, localDayKey } = require('../history');

/** @typedef {Record<string, Record<string, number>>} ClientHours */
/** @typedef {Record<string, {hours: Record<string, number>, through: string}>} TodayHours */

/** @param {any} raw @param {string[]} clients @returns {ClientHours | null} */
function readHourlyCounts(raw, clients) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  /** @type {ClientHours} */
  const result = Object.create(null);
  for (const client of clients) result[client] = {};
  for (const [hour, entries] of Object.entries(raw)) {
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:00$/.test(hour) || !entries || typeof entries !== 'object') continue;
    for (const [name, fields] of Object.entries(entries)) {
      const client = normalizeClientName(name);
      if (!client || !result[client] || !fields) continue;
      const total = fields.input + fields.output + fields.cache_read + fields.cache_write
        + (hasDisjointReasoning(client) ? fields.reasoning : 0);
      if (Number.isFinite(total) && total > 0) result[client][hour] = (result[client][hour] || 0) + total;
    }
  }
  return result;
}

/** @param {ClientHours} partitions @param {string} todayKey */
function splitHourlyCounts(partitions, todayKey) {
  /** @type {ClientHours} */
  const past = {};
  /** @type {ClientHours} */
  const today = {};
  for (const [client, hours] of Object.entries(partitions)) {
    past[client] = {};
    today[client] = {};
    for (const [hour, count] of Object.entries(hours)) {
      (hour.slice(0, 10) === todayKey ? today : past)[client][hour] = count;
    }
  }
  return { past, today };
}

/** @param {ClientHours} counts @param {string} through @returns {TodayHours} */
function coverTodayHours(counts, through) {
  return Object.fromEntries(Object.entries(counts).map(([client, hours]) => [client, { hours, through }]));
}

/** @param {Date} date */
function wallHour(date) {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate(), date.getHours());
}

const HOUR_MS = 3_600_000;

/** @param {Date} date @param {number} [offset] */
function hourlyKey(date, offset = 0) {
  return new Date(wallHour(date) + offset * HOUR_MS).toISOString().slice(0, 13).replace('T', ' ') + ':00';
}

/** @param {number} wall */
function localHourStart(wall) {
  const label = new Date(wall);
  const normalized = new Date(label.getUTCFullYear(), label.getUTCMonth(), label.getUTCDate(), label.getUTCHours());
  if (wallHour(normalized) === wall && normalized.getMinutes() === 0) return +normalized;
  // The Date constructor shifts a time in a DST gap forward by the gap size.
  // Find the transition itself so a partially skipped hour keeps its data.
  let high = +normalized;
  let low = high - (wallHour(normalized) - wall + normalized.getMinutes() * 60_000);
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (wallHour(new Date(mid)) < wall) low = mid;
    else high = mid;
  }
  return wallHour(new Date(high)) === wall ? high : null;
}

/**
 * @param {{partitions: ClientHours, from: string} | null} past
 * @param {TodayHours} today
 * @param {Date} now
 * @param {boolean} incomplete
 */
function recentTokenUsage(past, today, now, incomplete) {
  const bars = [];
  const todayKey = localDayKey(now);
  const clients = Object.values(today);
  const pastClients = Object.values(past?.partitions || {});
  let end = +now;
  for (let back = 0; back < 24; back++) {
    const start = localHourStart(wallHour(now) - back * HOUR_MS);
    if (start === null) continue;
    const key = hourlyKey(now, -back);
    const current = key.slice(0, 10) === todayKey;
    const values = current ? clients.map(client => client.hours[key]) : pastClients.map(hours => hours[key]);
    const confirmed = current ? clients.every(client => key <= client.through) : past && key >= past.from;
    const tokens = confirmed || values.some(value => value !== undefined)
      ? values.reduce((sum, value) => sum + (value || 0), 0)
      : null;
    bars.push({ start, end, tokens, partial: !confirmed });
    end = start;
    incomplete ||= !confirmed;
  }
  return { bars: bars.reverse(), incomplete };
}

module.exports = { coverTodayHours, hourlyKey, readHourlyCounts, recentTokenUsage, splitHourlyCounts };
