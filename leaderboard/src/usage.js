// Pure usage rules: what an upload may contain, how several devices become one
// day, and what that day costs at public prices. No database access here.
import catalog from '../../src/shared/clientCatalog.js';
import { HttpError } from './http.js';
import { priceFor } from './prices.js';

export const OTHER = 'other';
const TOOLS = new Set(catalog.CLIENT_IDS);
// These tools report the whole account on every device, so devices are not added.
const ACCOUNT_WIDE_TOOLS = new Set(['cursor']);

// Tool row:  [tokens, output, cache read, cache write, unclassified, messages, reported cost in micro-USD]
// Model row: [tokens, output, cache read, cache write, unclassified]
const TOOL_FIELDS = 7;
const MODEL_FIELDS = 5;
const MAX_SOURCES = 20;
const MAX_DAYS = 8000;
const MAX_ENTRIES = 60;
const DAY_MS = 86_400_000;

export const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10);
export const localDay = (now, offsetMinutes) => dayKey(now + offsetMinutes * 60_000);
export const addDays = (key, days) => dayKey(Date.parse(key) + days * DAY_MS);

export function weekStart(key) {
  return addDays(key, -((new Date(key).getUTCDay() + 6) % 7));
}

const invalid = (field) => new HttpError(400, 'invalid_usage', { field });

function checkRow(row, fields, field) {
  if (!Array.isArray(row) || row.length !== fields
    || !row.every(value => Number.isSafeInteger(value) && value >= 0)) throw invalid(field);
  const [tokens, output, cacheRead, cacheWrite, unclassified] = row;
  if (output + cacheRead + cacheWrite + unclassified > tokens) throw invalid(field);
  return row;
}

const addInto = (target, key, row) => {
  const current = target[key];
  target[key] = current ? current.map((value, index) => value + row[index]) : [...row];
};

function checkRows(value, fields, field, rename) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid(field);
  const names = Object.keys(value).sort();
  if (names.length > MAX_ENTRIES) throw invalid(field);
  const rows = Object.create(null);
  for (const name of names) {
    const row = checkRow(value[name], fields, field);
    if (row[0] > 0 || row[5] > 0) addInto(rows, rename(name), row);
  }
  return rows;
}

const toolName = (name) => TOOLS.has(name) ? name : OTHER;
const modelName = (name) => /^[a-z0-9][\w.:/@+ -]{0,79}$/i.test(name) ? name : OTHER;
const sumTokens = (rows) => Object.values(rows).reduce((sum, row) => sum + row[0], 0);

// Returns { offset, sources: Map(source -> Map(date -> [tools, models])) }.
export function parseUpload(body, now) {
  const { offset } = body;
  if (!Number.isInteger(offset) || offset < -720 || offset > 840) throw invalid('offset');
  if (!Array.isArray(body.sources) || !body.sources.length || body.sources.length > MAX_SOURCES) throw invalid('sources');
  const latest = localDay(now, 840);
  const sources = new Map();
  let days = 0;
  for (const source of body.sources) {
    if (!/^[a-f0-9]{32}$/.test(source?.id) || sources.has(source.id)) throw invalid('source');
    if (!Array.isArray(source.days)) throw invalid('days');
    if ((days += source.days.length) > MAX_DAYS) throw invalid('days');
    const byDate = new Map();
    for (const day of source.days) {
      const date = day?.date;
      if (typeof date !== 'string' || !/^20\d{2}-\d{2}-\d{2}$/.test(date)
        || Number.isNaN(Date.parse(date)) || dayKey(Date.parse(date)) !== date
        || date > latest || date < '2023-01-01' || byDate.has(date)) throw invalid('date');
      const tools = checkRows(day.tools, TOOL_FIELDS, 'tools', toolName);
      const models = checkRows(day.models, MODEL_FIELDS, 'models', modelName);
      if (sumTokens(tools) !== sumTokens(models)) throw invalid('models');
      byDate.set(date, [tools, models]);
    }
    sources.set(source.id, byDate);
  }
  return { offset, sources };
}

const isEmpty = (rows) => Object.keys(rows).length === 0;

// Combines every device's version of one day into the day that is ranked.
export function mergeDay(versions) {
  const tools = Object.create(null);
  const models = Object.create(null);
  // A renamed device uploads the same day under a new id; count it once.
  const identity = ([dayTools, dayModels]) => JSON.stringify([
    Object.entries(dayTools).map(([tool, row]) => [tool, row.slice(0, 6)]), dayModels
  ]);
  const distinct = [...new Map(versions.map(day => [identity(day), day])).values()];
  const winner = {};
  distinct.forEach(([dayTools], index) => {
    for (const tool of ACCOUNT_WIDE_TOOLS) {
      const tokens = dayTools[tool]?.[0] || 0;
      if (tokens > (winner[tool]?.tokens || 0)) winner[tool] = { index, tokens };
    }
  });
  distinct.forEach(([dayTools, dayModels], index) => {
    let dropped = 0;
    for (const [tool, row] of Object.entries(dayTools)) {
      if (winner[tool] && winner[tool].index !== index) dropped += row[0];
      else addInto(tools, tool, row);
    }
    // Uploads do not say which models a tool used, so the skipped copy comes off
    // that device's models in proportion.
    const total = sumTokens(dayTools);
    const keep = total ? (total - dropped) / total : 1;
    if (keep === 0) return;
    for (const [model, row] of Object.entries(dayModels)) {
      addInto(models, model, keep === 1 ? row : row.map(value => Math.round(value * keep)));
    }
  });
  return [tools, models];
}

// Price is always the public list price: the reported cost can come from a price
// the user typed in. Returns [micro-USD, tokens left out because no price applies].
export function modelCost(name, [tokens, output, cacheRead, cacheWrite, unclassified]) {
  const price = priceFor(name);
  if (!price) return [0, tokens];
  const input = tokens - output - cacheRead - cacheWrite - unclassified;
  const [, inputPrice, outputPrice, readPrice, writePrice] = price;
  return [Math.round((input * inputPrice + output * outputPrice
    + cacheRead * readPrice + cacheWrite * writePrice) / 1e6), unclassified];
}

// Summary: { t: [tokens, cost, output, unpriced, cache read, cache write, unclassified, messages],
//   c: { tool: [tokens, cost, messages] }, m: { model: [tokens, cost] } }
export function summarize(days) {
  const totals = [0, 0, 0, 0, 0, 0, 0, 0];
  const c = Object.create(null);
  const m = Object.create(null);
  for (const [tools, models] of days) {
    let dayCost = 0;
    for (const [name, row] of Object.entries(models)) {
      const [cost, unpriced] = modelCost(name, row);
      dayCost += cost;
      [row[0], cost, row[1], unpriced, row[2], row[3], row[4]].forEach((value, index) => { totals[index] += value; });
      // A name without a public price may be private, so it is never listed.
      addInto(m, priceFor(name)?.[0] || OTHER, [row[0], cost]);
    }
    // The day's list-price cost is split between tools by what they reported.
    const rows = Object.entries(tools);
    const reported = rows.reduce((sum, [, row]) => sum + row[6], 0);
    const tokens = sumTokens(tools);
    for (const [tool, row] of rows) {
      const share = reported ? row[6] / reported : tokens ? row[0] / tokens : 0;
      totals[7] += row[5];
      addInto(c, tool, [row[0], Math.round(dayCost * share), row[5]]);
    }
  }
  return { t: totals, c, m };
}

export function addSummaries(list) {
  const result = { t: [0, 0, 0, 0, 0, 0, 0, 0], c: Object.create(null), m: Object.create(null) };
  for (const { t, c, m } of list) {
    t.forEach((value, index) => { result.t[index] += value; });
    for (const [key, row] of Object.entries(c)) addInto(result.c, key, row);
    for (const [key, row] of Object.entries(m)) addInto(result.m, key, row);
  }
  return result;
}

// rows: [{ source, month, data }] with data { dayOfMonth: [tools, models] }.
export function mergeRows(rows) {
  const versions = new Map();
  for (const { month, data } of rows) {
    for (const [day, value] of Object.entries(data)) {
      if (isEmpty(value[0]) && isEmpty(value[1])) continue;
      const date = `${month}-${day}`;
      if (!versions.has(date)) versions.set(date, []);
      versions.get(date).push(value);
    }
  }
  return new Map([...versions].sort(([a], [b]) => a < b ? -1 : 1).map(([date, list]) => [date, mergeDay(list)]));
}

export function streaks(dates, today) {
  let current = 0;
  let longest = 0;
  let run = 0;
  let previous = '';
  for (const date of dates) {
    run = previous && addDays(previous, 1) === date ? run + 1 : 1;
    longest = Math.max(longest, run);
    previous = date;
  }
  // Today may simply not have started yet, so yesterday still keeps the streak.
  if (previous && previous >= addDays(today, -1)) current = run;
  return { current, longest };
}
