// @ts-check
'use strict';

const crypto = require('node:crypto');
const { CLIENT_IDS } = require('../../shared/clientCatalog');
const { resolveModelKey } = require('../../shared/leaderboardModel');

// Turns the History the App already keeps for each device into the numbers the
// leaderboard accepts. Nothing here reads sessions, projects, titles or names: a
// day holds counts per tool and model, and a device is only a hash.

const OTHER = 'other';
const TOOLS = new Set(CLIENT_IDS);
// The most days the service takes at once (MAX_DAYS in leaderboard/src/usage.js).
const MAX_DAYS_PER_UPLOAD = 1000;

/** @param {string} deviceId */
function deviceSource(deviceId) {
  return crypto.createHash('sha256').update(`token-monitor-leaderboard:${deviceId}`).digest('hex').slice(0, 32);
}

/** @param {unknown} value */
const count = (value) => Math.max(0, Math.round(Number(value) || 0));

/** @param {any} value */
function parts(value) {
  const tokens = count(value.tokens);
  const output = Math.min(count(value.outputTokens), tokens);
  const cacheRead = Math.min(count(value.cacheReadTokens), tokens - output);
  const cacheWrite = Math.min(count(value.cacheWriteTokens), tokens - output - cacheRead);
  const unclassified = Math.min(count(value.unclassifiedTokens), tokens - output - cacheRead - cacheWrite);
  return [tokens, output, cacheRead, cacheWrite, unclassified];
}

/** @param {Record<string, number[]>} rows @param {string} name @param {number[]} row */
function add(rows, name, row) {
  rows[name] = rows[name] ? rows[name].map((value, index) => value + row[index]) : row;
}

/** @param {Record<string, number[]>} rows */
const total = (rows) => Object.values(rows).reduce((sum, row) => sum + row[0], 0);
/** @param {Record<string, number[]>} rows */
const sorted = (rows) => Object.fromEntries(Object.entries(rows).sort(([a], [b]) => (a < b ? -1 : 1)));

/**
 * @param {any} day one History day
 * @param {(key: string) => boolean} isListed
 */
function buildDay(day, isListed) {
  /** @type {Record<string, number[]>} */
  const tools = Object.create(null);
  /** @type {Record<string, number[]>} */
  const models = Object.create(null);
  for (const [tool, value] of Object.entries(day.perClient || {})) {
    const row = parts(value);
    const messages = count(/** @type {any} */ (value).messages);
    if (row[0] || messages) add(tools, TOOLS.has(tool) ? tool : OTHER, [...row, messages, count(/** @type {any} */ (value).cost * 1e6)]);
  }
  for (const [model, value] of Object.entries(day.perModel || {})) {
    const row = parts(value);
    // The listed key, not the raw name: a private path in front of a public model
    // ("my-company/gpt-5.5") must not leave the computer either.
    if (row[0]) add(models, resolveModelKey(model, isListed) || OTHER, row);
  }
  // Older records can attribute less to models than to tools, or the reverse.
  const gap = total(tools) - total(models);
  if (gap > 0) add(models, OTHER, [gap, 0, 0, 0, gap]);
  if (gap < 0) add(tools, OTHER, [-gap, 0, 0, 0, -gap, 0, 0]);
  return { date: String(day.date), tools: sorted(tools), models: sorted(models) };
}

/** @param {{ date: string, tools: object, models: object }} day */
const dayHash = (day) => crypto.createHash('sha256').update(JSON.stringify([day.tools, day.models])).digest('base64url').slice(0, 12);

/**
 * What to send next, newest month first, given what the service already has.
 * `sent` maps source -> date -> hash. A day is only withdrawn when the person chose
 * to leave it out; one that merely went missing locally stays as it was.
 *
 * @param {{
 *   devices: Array<{ source: string, included: boolean, days: any[] }>,
 *   sent: Record<string, Record<string, string>>,
 *   isListed: (key: string) => boolean,
 *   since?: string
 * }} input
 */
function planUpload({ devices, sent, isListed, since = '' }) {
  /** @type {Array<{ source: string, day: any, hash: string }>} */
  const changes = [];
  for (const { source, included, days } of devices) {
    const known = sent[source] || {};
    for (const raw of included ? days : []) {
      const date = String(raw?.date || '');
      if (date < since) continue;
      const day = buildDay(raw, isListed);
      const hash = dayHash(day);
      if (known[date] ? known[date] !== hash : Object.keys(day.tools).length) changes.push({ source, day, hash });
    }
    for (const date of Object.keys(known)) {
      if (!included || date < since) changes.push({ source, day: { date, tools: {}, models: {} }, hash: '' });
    }
  }
  changes.sort((a, b) => (a.day.date < b.day.date ? 1 : a.day.date > b.day.date ? -1 : 0));
  const months = [...new Set(changes.map(change => change.day.date.slice(0, 7)))];
  /** @type {typeof changes} */
  let batch = [];
  for (const month of months) {
    const next = changes.filter(change => change.day.date.startsWith(month));
    if (batch.length && batch.length + next.length > MAX_DAYS_PER_UPLOAD) break;
    batch = batch.concat(next);
  }
  const sources = [...new Set(batch.map(change => change.source))].map(id => ({
    id, days: batch.filter(change => change.source === id).map(change => change.day)
  }));
  return { sources, batch, remaining: changes.length - batch.length };
}

/** @param {Record<string, Record<string, string>>} sent @param {Array<{ source: string, day: any, hash: string }>} batch */
function markSent(sent, batch) {
  const next = Object.fromEntries(Object.entries(sent).map(([source, days]) => [source, { ...days }]));
  for (const { source, day, hash } of batch) {
    next[source] ||= {};
    if (hash) next[source][day.date] = hash;
    else delete next[source][day.date];
  }
  return next;
}

module.exports = { buildDay, deviceSource, markSent, planUpload };
