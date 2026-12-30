// Pure usage rules: what an upload may contain, how several devices become one
// day, and what that day costs. No database access here.
import catalog from '../../src/shared/clientCatalog.js';
import { dayKey, addDays } from './dates.js';
import { HttpError } from './http.js';
import { modelInfo } from './prices.js';

export const OTHER = 'other';
export const byTokens = (rows) => Object.entries(rows).sort((a, b) => b[1][0] - a[1][0]);
const TOOLS = new Set(catalog.CLIENT_IDS);
// These tools report the whole account on every device, so devices are not added.
const ACCOUNT_WIDE_TOOLS = new Set(['cursor']);

// Tool row:  [tokens, output, cache read, cache write, unclassified, reported cost in micro-USD, messages]
// Model row: the same without messages
// allTime:   the first five, for a device whose days lost their token types
const TOOL_FIELDS = 7;
const MODEL_FIELDS = 6;
const TYPE_FIELDS = 5;
// Far above real use, for one upload and for an account.
export const MAX_SOURCES = 30;
const MAX_DAYS = 1000;
const MAX_ENTRIES = 200;

export const localDay = (now, offsetMinutes) => dayKey(now + offsetMinutes * 60_000);
const isDate = (value) => typeof value === 'string' && /^20\d{2}-\d{2}-\d{2}$/.test(value)
  && !Number.isNaN(Date.parse(value)) && dayKey(Date.parse(value)) === value;

export { addDays };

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
  if (!current) target[key] = [...row];
  else for (let i = 0; i < current.length; i++) current[i] += row[i];
};

function checkRows(value, fields, field, rename) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid(field);
  const names = Object.keys(value).sort();
  if (names.length > MAX_ENTRIES) throw invalid(field);
  const rows = Object.create(null);
  for (const name of names) {
    const row = checkRow(value[name], fields, field);
    if (row[0] > 0 || row[6] > 0) addInto(rows, rename(name), row);
  }
  return rows;
}

const toolName = (name) => TOOLS.has(name) ? name : OTHER;
// The App's hash that tells one device from another.
export const isSource = (value) => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
const modelName = (name) => /^[a-z0-9][\w.:/@+ -]{0,79}$/i.test(name) ? name : OTHER;
const sumTokens = (rows) => Object.values(rows).reduce((sum, row) => sum + row[0], 0);

// Returns { offset, sources: Map(source -> Map(date -> [tools, models])), allTime: Map(source -> row) }.
export function parseUpload(body, now) {
  const { offset } = body;
  if (!Number.isInteger(offset) || offset < -720 || offset > 840) throw invalid('offset');
  if (!Array.isArray(body.sources) || !body.sources.length || body.sources.length > MAX_SOURCES) throw invalid('sources');
  const latest = localDay(now, 840);
  const sources = new Map();
  const allTime = new Map();
  let days = 0;
  for (const source of body.sources) {
    if (!isSource(source?.id) || sources.has(source.id)) throw invalid('source');
    if (!Array.isArray(source.days)) throw invalid('days');
    if ((days += source.days.length) > MAX_DAYS) throw invalid('days');
    const byDate = new Map();
    for (const day of source.days) {
      const date = day?.date;
      if (!isDate(date) || date > latest || date < '2023-01-01' || byDate.has(date)) throw invalid('date');
      const tools = checkRows(day.tools, TOOL_FIELDS, 'tools', toolName);
      const models = checkRows(day.models, MODEL_FIELDS, 'models', modelName);
      if (sumTokens(tools) !== sumTokens(models)) throw invalid('models');
      byDate.set(date, [tools, models]);
    }
    sources.set(source.id, byDate);
    if (source.allTime !== undefined) allTime.set(source.id, checkRow(source.allTime, TYPE_FIELDS, 'allTime'));
  }
  return { offset, sources, allTime };
}

const isEmpty = (rows) => Object.keys(rows).length === 0;

// A device's copy of a day can lose its token types (it syncs them for 30 days) or be
// priced again. It is the same usage as long as these stay equal.
const sameUsage = ([tools, models]) => JSON.stringify([
  Object.entries(tools).map(([tool, row]) => [tool, row[0], row[6]]), Object.entries(models).map(([model, row]) => [model, row[0]])
]);
const unclassifiedIn = ([, models]) => Object.values(models).reduce((sum, row) => sum + row[4], 0);
export const saysLess = (day, held) => unclassifiedIn(day) > unclassifiedIn(held) && sameUsage(day) === sameUsage(held);

// Combines every device's version of one day into the day that is ranked.
function mergeDay(versions) {
  if (versions.length === 1) return versions[0];
  const tools = Object.create(null);
  const models = Object.create(null);
  // A renamed device uploads the same day under a new id; count its fullest copy once.
  const distinct = [...new Map([...versions].sort((a, b) => unclassifiedIn(b) - unclassifiedIn(a))
    .map(day => [sameUsage(day), day])).values()];
  // Past days tie. Then the copy next to the most other usage stays, because skipping one
  // also costs that device's other models a share, see below.
  const winner = {};
  distinct.forEach(([dayTools], index) => {
    const all = sumTokens(dayTools);
    for (const tool of ACCOUNT_WIDE_TOOLS) {
      const tokens = dayTools[tool]?.[0] || 0;
      const best = winner[tool] || { tokens: 0, all: 0 };
      if (tokens > best.tokens || tokens && tokens === best.tokens && all > best.all) winner[tool] = { index, tokens, all };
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
    // Rounded down, so the parts of a row never exceed it. The first model takes what that leaves over.
    let left = total - dropped;
    const kept = Object.entries(dayModels).map(([model, row]) => [model, keep === 1 ? row : row.map(value => Math.floor(value * keep))]);
    for (const [, row] of kept) left -= row[0];
    if (left) kept[0][1][0] += left;
    for (const [model, row] of kept) addInto(models, model, row);
  });
  return [tools, models];
}

// What Claude Opus 4.1 costs, the dearest model in wide use. An unlisted model never counts for more.
const CEILING = [15e6, 75e6, 1.5e6, 18.75e6];

// The cost the App reported, which knows what each request cost: a long one, faster service
// and a longer cache are dearer, and a day's totals no longer show them. A price the user
// typed in could make it anything, so the model's dearest public prices are the limit, with
// half of the tokens of unknown type being output, the most review.js finds normal.
// Without a reported cost it is the plain public price.
// Returns [micro-USD, tokens left out because no price applies].
function modelCost(price, [tokens, output, cacheRead, cacheWrite, unclassified, reported]) {
  const input = tokens - output - cacheRead - cacheWrite - unclassified;
  const typed = (rates) => (input * rates[0] + output * rates[1] + cacheRead * rates[2] + cacheWrite * rates[3]) / 1e6;
  if (reported) {
    const most = price ? price.slice(5) : CEILING;
    return [Math.round(Math.min(reported, typed(most) + unclassified * (most[0] + most[1]) / 2e6)), 0];
  }
  return price ? [Math.round(typed(price.slice(1))), unclassified] : [0, tokens];
}

// Store just the public list fields with the account, shared by every ranking.
export function boardHighlights(mix) {
  return {
    tools: byTokens(mix.c).slice(0, 4).map(([name, [tokens]]) => ({ name, tokens })),
    model: byTokens(mix.m)[0]?.[0] || OTHER
  };
}

// Summary: { t: [tokens, cost, output, unpriced, cache read, cache write, unclassified, messages],
//   c: { tool: [tokens, cost, messages] }, m: { model: [tokens, cost] } }
// Share model lookups only within a synchronous pass over one price catalogue.
export function summarize(days, resolved = new Map()) {
  const totals = [0, 0, 0, 0, 0, 0, 0, 0];
  const c = Object.create(null);
  const m = Object.create(null);
  for (const [tools, models] of days) {
    let dayCost = 0;
    for (const [name, row] of Object.entries(models)) {
      if (!resolved.has(name)) resolved.set(name, modelInfo(name));
      const model = resolved.get(name);
      const [cost, unpriced] = modelCost(model.price, row);
      dayCost += cost;
      totals[0] += row[0];
      totals[1] += cost;
      totals[2] += row[1];
      totals[3] += unpriced;
      totals[4] += row[2];
      totals[5] += row[3];
      totals[6] += row[4];
      // Any other name may be private, so it is never listed.
      addInto(m, model.name || OTHER, [row[0], cost]);
    }
    // The day's cost is split between tools by what they reported.
    const rows = Object.entries(tools);
    const reported = rows.reduce((sum, [, row]) => sum + row[5], 0);
    const tokens = sumTokens(tools);
    for (const [tool, row] of rows) {
      const share = reported ? row[5] / reported : tokens ? row[0] / tokens : 0;
      totals[7] += row[6];
      addInto(c, tool, [row[0], Math.round(dayCost * share), row[6]]);
    }
  }
  return { t: totals, c, m };
}

// [input, output, cache read, cache write] of a row or of the same fields of a summary
export const typesOf = ([tokens, output, cacheRead, cacheWrite, unclassified]) => [tokens - output - cacheRead - cacheWrite - unclassified, output, cacheRead, cacheWrite];
const atMost = (values, limit) => {
  const sum = values.reduce((total, value) => total + value, 0);
  return sum > limit ? values.map(value => Math.floor(value * limit / sum)) : values;
};

// Tokens by type over all time, as [input, output, cache read, cache write, unclassified].
// A device whose days lost their types still knows them for its whole history, so its
// unclassified tokens get what that total holds beyond the days that kept them.
export function allTimeTypes({ t: [tokens, , output, , cacheRead, cacheWrite, unclassified] }, rows, allTime) {
  let found = [0, 0, 0, 0];
  for (const [source, totals] of Object.entries(allTime)) {
    const days = rows.filter(row => row.source === source).flatMap(row => Object.values(row.data)).flatMap(([, models]) => Object.values(models));
    const known = [0, 1, 2, 3, 4].map(field => days.reduce((sum, row) => sum + row[field], 0));
    const beyond = typesOf(totals).map((value, index) => Math.max(0, value - typesOf(known)[index]));
    found = atMost(beyond, known[4]).map((value, index) => value + found[index]);
  }
  // A renamed device's days count once, but both of its names may bring a total.
  found = atMost(found, unclassified);
  return [...typesOf([tokens, output, cacheRead, cacheWrite, unclassified]).map((value, index) => value + found[index]),
    unclassified - found.reduce((sum, value) => sum + value, 0)];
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
