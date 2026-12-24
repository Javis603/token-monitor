// @ts-check
'use strict';

const crypto = require('node:crypto');
const { CLIENT_IDS } = require('../../shared/clientCatalog');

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

/**
 * A synced device keeps token types for its last 30 days only. As in the App's History,
 * a row that does not say how many tokens are unclassified is complete only when its
 * day is; otherwise the type of its other tokens is unknown.
 * @param {any} value @param {boolean} complete
 */
function parts(value, complete) {
  const tokens = count(value.tokens);
  const output = Math.min(count(value.outputTokens), tokens);
  const cacheRead = Math.min(count(value.cacheReadTokens), tokens - output);
  const cacheWrite = Math.min(count(value.cacheWriteTokens), tokens - output - cacheRead);
  const rest = tokens - output - cacheRead - cacheWrite;
  const unclassified = Object.hasOwn(value, 'unclassifiedTokens') ? Math.min(count(value.unclassifiedTokens), rest) : complete ? 0 : rest;
  return [tokens, output, cacheRead, cacheWrite, unclassified];
}

/** @param {Record<string, number[]>} rows @param {string} name @param {number[]} row */
function add(rows, name, row) {
  rows[name] = rows[name] ? rows[name].map((value, index) => value + row[index]) : row;
}

/**
 * What each model used on days that know its token types: input, output, cache read,
 * cache write and the App's cost in US dollars. Other days leave the model at zero.
 * @param {Array<{ days: any[] }>} devices
 */
function modelUsage(devices) {
  /** @type {Record<string, number[]>} */
  const models = Object.create(null);
  for (const day of devices.flatMap(device => device.days)) {
    for (const [model, value] of Object.entries(day.perModel || {})) {
      const [tokens, output, cacheRead, cacheWrite, unclassified] = parts(value, day.tokenComponentsAvailable === true);
      add(models, model, unclassified ? [0, 0, 0, 0, 0]
        : [tokens - output - cacheRead - cacheWrite, output, cacheRead, cacheWrite, Number(value.cost) || 0]);
    }
  }
  return models;
}

/** @param {Record<string, number[]>} rows */
const total = (rows) => Object.values(rows).reduce((sum, row) => sum + row[0], 0);
/** @param {Record<string, number[]>} rows */
const sorted = (rows) => Object.fromEntries(Object.entries(rows).sort(([a], [b]) => (a < b ? -1 : 1)));

/**
 * @param {any} day one History day
 * @param {(model: string) => string} publicModel the listed key a model goes by, or ''
 */
function buildDay(day, publicModel) {
  /** @type {Record<string, number[]>} */
  const tools = Object.create(null);
  /** @type {Record<string, number[]>} */
  const models = Object.create(null);
  const complete = day.tokenComponentsAvailable === true;
  const row = (/** @type {any} */ value) => [...parts(value, complete), count(value.cost * 1e6)];
  for (const [tool, value] of Object.entries(day.perClient || {})) {
    const next = [...row(value), count(/** @type {any} */ (value).messages)];
    if (next[0] || next[6]) add(tools, TOOLS.has(tool) ? tool : OTHER, next);
  }
  for (const [model, value] of Object.entries(day.perModel || {})) {
    const next = row(value);
    // The listed key, not the raw name: a private path in front of a public model
    // ("my-company/gpt-5.5") must not leave the computer either.
    if (next[0]) add(models, publicModel(model) || OTHER, next);
  }
  // Older records can attribute less to models than to tools, or the reverse.
  const gap = total(tools) - total(models);
  if (gap > 0) add(models, OTHER, [gap, 0, 0, 0, gap, 0]);
  if (gap < 0) add(tools, OTHER, [-gap, 0, 0, 0, -gap, 0, 0]);
  return { date: String(day.date), tools: sorted(tools), models: sorted(models) };
}

/** @param {{ models: Record<string, number[]> }} day */
const lacksTypes = (day) => Object.values(day.models).some(row => row[4] > 0);

/**
 * A device's all-time tokens by type, for when its days no longer have them.
 * @param {any} period the device's all-time figures @param {Array<{ models: Record<string, number[]> }>} days
 */
function allTimeTypes(period, days) {
  if (!period || !days.some(lacksTypes)) return {};
  return { allTime: parts({ ...period, tokens: period.totalTokens }, period.capabilities?.tokenComponents === true) };
}

/** @param {{ date: string, tools: object, models: object }} day */
const dayHash = (day) => crypto.createHash('sha256').update(JSON.stringify([day.tools, day.models])).digest('base64url').slice(0, 12);

/**
 * What to send next, newest month first, given what the service already has.
 * `sent` maps source -> date -> hash. A day is only withdrawn when the person chose
 * to leave it out; one that merely went missing locally stays as it was.
 *
 * @param {{
 *   devices: Array<{ source: string, included: boolean, days: any[], period?: any }>,
 *   sent: Record<string, Record<string, string>>,
 *   publicModel: (model: string) => string,
 *   since?: string
 * }} input
 */
function planUpload({ devices, sent, publicModel, since = '' }) {
  /** @type {Array<{ source: string, day: any, hash: string }>} */
  const changes = [];
  /** @type {Map<string, { allTime?: number[] }>} */
  const totals = new Map();
  for (const { source, included, days, period } of devices) {
    const known = sent[source] || {};
    /** @type {Array<ReturnType<typeof buildDay>>} */
    const built = [];
    for (const raw of included ? days : []) {
      const date = String(raw?.date || '');
      if (date < since) continue;
      const day = buildDay(raw, publicModel);
      built.push(day);
      const hash = dayHash(day);
      if (known[date] ? known[date] !== hash : Object.keys(day.tools).length) changes.push({ source, day, hash });
    }
    for (const date of Object.keys(known)) {
      if (!included || date < since) changes.push({ source, day: { date, tools: {}, models: {} }, hash: '' });
    }
    // Someone who left out past usage would send it with the total.
    if (!since) totals.set(source, allTimeTypes(period, built));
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
    id, ...totals.get(id), days: batch.filter(change => change.source === id).map(change => change.day)
  }));
  return { sources, batch, remaining: changes.length - batch.length };
}

/** A day the service may hold with these figures, with others or not at all. */
const UNSURE = '?';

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

/**
 * Sends all these days again, or withdraws those that are no longer shared.
 * @param {Record<string, Record<string, string>>} sent
 */
function markUnsure(sent) {
  return Object.fromEntries(Object.entries(sent).map(([source, days]) =>
    [source, Object.fromEntries(Object.keys(days).map(date => [date, UNSURE]))]));
}

module.exports = { UNSURE, allTimeTypes, buildDay, deviceSource, markSent, markUnsure, modelUsage, planUpload };
