import crypto from 'node:crypto';
import clientCatalog from '../../shared/clientCatalog.js';

// Turns the History the App already keeps for each device into the numbers the
// leaderboard accepts. Nothing here reads sessions, projects, titles or names: a
// day holds counts per tool and model, and a device is only a hash.

/** Counts by tool or model name. The column layouts are at the top of leaderboard/src/usage.js. */
export type Rows = Record<string, number[]>;
export type Day = { date: string; tools: Rows; models: Rows };
/** A hash of each day the service holds, by source and date. */
export type Sent = Record<string, Record<string, string>>;
export type Change = { source: string; day: Day; hash: string };
/** The listed key a model goes by, or ''. */
export type PublicModel = (model: string) => string;

/** Usage of one tool or model, as the App's History has it. Older records and other devices leave fields out. */
type Usage = {
  tokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  unclassifiedTokens?: number;
  cost?: number;
  messages?: number;
};
export type HistoryDay = {
  date: string;
  tokenComponentsAvailable?: boolean;
  perClient?: Record<string, Usage>;
  perModel?: Record<string, Usage>;
};
export type AllTime = Usage & { totalTokens?: number; capabilities?: { tokenComponents?: boolean } };

type PlanInput = {
  devices: Array<{ source: string; included: boolean; days: HistoryDay[]; period?: AllTime }>;
  sent: Sent;
  publicModel: PublicModel;
  since?: string;
  /** Earliest day each device lets another computer send for it. */
  starts?: Record<string, string>;
};

const OTHER = 'other';
const TOOLS = new Set(clientCatalog.CLIENT_IDS);
// The most days the service takes at once (MAX_DAYS in leaderboard/src/usage.js).
const MAX_DAYS_PER_UPLOAD = 1000;
// The service takes 4 MiB.
const MAX_CHARS_PER_UPLOAD = 3_000_000;

export function deviceSource(deviceId: string): string {
  return crypto.createHash('sha256').update(`token-monitor-leaderboard:${deviceId}`).digest('hex').slice(0, 32);
}

const count = (value: unknown) => Math.max(0, Math.round(Number(value) || 0));

/**
 * A synced device keeps token types for its last 30 days only. As in the App's History,
 * a row that does not say how many tokens are unclassified is complete only when its
 * day is; otherwise the type of its other tokens is unknown.
 */
function parts(value: Usage, complete: boolean): number[] {
  const tokens = count(value.tokens);
  const output = Math.min(count(value.outputTokens), tokens);
  const cacheRead = Math.min(count(value.cacheReadTokens), tokens - output);
  const cacheWrite = Math.min(count(value.cacheWriteTokens), tokens - output - cacheRead);
  const rest = tokens - output - cacheRead - cacheWrite;
  const unclassified = Object.hasOwn(value, 'unclassifiedTokens') ? Math.min(count(value.unclassifiedTokens), rest) : complete ? 0 : rest;
  return [tokens, output, cacheRead, cacheWrite, unclassified];
}

function add(rows: Rows, name: string, row: number[]): void {
  rows[name] = rows[name] ? rows[name].map((value, index) => value + row[index]) : row;
}

/**
 * What each model used on days that know its token types: input, output, cache read,
 * cache write and the App's cost in US dollars. Other days leave the model at zero.
 */
export function modelUsage(devices: Array<{ days: HistoryDay[] }>): Rows {
  const models: Rows = Object.create(null);
  for (const day of devices.flatMap(device => device.days)) {
    for (const [model, value] of Object.entries(day.perModel || {})) {
      const [tokens, output, cacheRead, cacheWrite, unclassified] = parts(value, day.tokenComponentsAvailable === true);
      add(models, model, unclassified ? [0, 0, 0, 0, 0]
        : [tokens - output - cacheRead - cacheWrite, output, cacheRead, cacheWrite, Number(value.cost) || 0]);
    }
  }
  return models;
}

const total = (rows: Rows) => Object.values(rows).reduce((sum, row) => sum + row[0], 0);
const sorted = (rows: Rows): Rows => Object.fromEntries(Object.entries(rows).sort(([a], [b]) => (a < b ? -1 : 1)));

/** One History day as the service takes it. */
export function buildDay(day: HistoryDay, publicModel: PublicModel): Day {
  const tools: Rows = Object.create(null);
  const models: Rows = Object.create(null);
  const complete = day.tokenComponentsAvailable === true;
  const row = (value: Usage) => [...parts(value, complete), count(Number(value.cost) * 1e6)];
  for (const [tool, value] of Object.entries(day.perClient || {})) {
    const next = [...row(value), count(value.messages)];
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

const lacksTypes = (day: Day) => Object.values(day.models).some(row => row[4] > 0);

/** A device's all-time tokens by type, for when its days no longer have them. */
export function allTimeTypes(period: AllTime | undefined, days: Day[]): { allTime?: number[] } {
  if (!period || !days.some(lacksTypes)) return {};
  return { allTime: parts({ ...period, tokens: period.totalTokens }, period.capabilities?.tokenComponents === true) };
}

const dayHash = (day: Day) => crypto.createHash('sha256').update(JSON.stringify([day.tools, day.models])).digest('base64url').slice(0, 12);

const withdrawal = (source: string, date: string): Change => ({ source, day: { date, tools: {}, models: {} }, hash: '' });

/**
 * What to send next, newest month first, given what the service already has.
 * A day is only withdrawn when the person chose to leave past usage out; one that merely
 * went missing locally stays as it was. The service itself drops a device left out.
 */
export function planUpload({ devices, sent, publicModel, since = '', starts = {} }: PlanInput) {
  const changes: Change[] = [];
  const totals = new Map<string, { allTime?: number[] }>();
  for (const { source, included, days, period } of devices) {
    const known = sent[source] || {};
    const start = starts[source] || '';
    const built: Day[] = [];
    for (const raw of included ? days : []) {
      const date = String(raw?.date || '');
      if (date < since || date < start) continue;
      const day = buildDay(raw, publicModel);
      built.push(day);
      const hash = dayHash(day);
      if (known[date] ? known[date] !== hash : Object.keys(day.tools).length) changes.push({ source, day, hash });
    }
    // Someone who left out past usage would send it with the total.
    if (!since && !start) totals.set(source, allTimeTypes(period, built));
  }
  // Also withdraw days from devices that went missing. The service already
  // trimmed anything before a device's own start, so omit those dates entirely.
  if (since) {
    for (const [source, known] of Object.entries(sent)) {
      const start = starts[source] || '';
      for (const date of Object.keys(known)) {
        if (date < since && date >= start) changes.push(withdrawal(source, date));
      }
    }
  }
  changes.sort((a, b) => (a.day.date < b.day.date ? 1 : a.day.date > b.day.date ? -1 : 0));
  // A device's month goes out whole. Old days that join a month the service already has look like
  // a rewritten past, which it holds for review.
  const months = new Map<string, Change[]>();
  for (const change of changes) {
    const month = `${change.day.date.slice(0, 7)} ${change.source}`;
    months.set(month, [...months.get(month) || [], change]);
  }
  const batch: Change[] = [];
  let chars = 0;
  for (const month of months.values()) {
    chars += JSON.stringify(month.map(change => change.day)).length;
    if (batch.length && (batch.length + month.length > MAX_DAYS_PER_UPLOAD || chars > MAX_CHARS_PER_UPLOAD)) break;
    batch.push(...month);
  }
  const sources = [...new Set(batch.map(change => change.source))].map(id => ({
    id, ...totals.get(id), days: batch.filter(change => change.source === id).map(change => change.day)
  }));
  return { sources, batch, remaining: changes.length - batch.length };
}

/** A day the service may hold with these figures, with others or not at all. */
export const UNSURE = '?';

export function markSent(sent: Sent, batch: Change[]): Sent {
  const next = Object.fromEntries(Object.entries(sent).map(([source, days]) => [source, { ...days }]));
  for (const { source, day, hash } of batch) {
    next[source] ||= {};
    if (hash) next[source][day.date] = hash;
    else delete next[source][day.date];
  }
  return next;
}

/** Sends all these days again, or withdraws those that are no longer shared. */
export function markUnsure(sent: Sent): Sent {
  return Object.fromEntries(Object.entries(sent).map(([source, days]) =>
    [source, Object.fromEntries(Object.keys(days).map(date => [date, UNSURE]))]));
}
