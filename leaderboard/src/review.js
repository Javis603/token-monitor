// Signs that an account needs a person to look at it. Usage comes from the user's
// own computer and cannot be proven, so these only hold an account back for review.
// Starting values; tune them during the beta. In December 2026 the leader of a public
// board with 2,700 people averaged 40e9 tokens a day, and ten people were above 1.8e12.
export const MAX_DAY_TOKENS = 100e9;
export const HIGH_TOTAL_TOKENS = 2e12;
export const MAX_DAY_OUTPUT = 10e9;
const OUTPUT_HEAVY_TOKENS = 1e9;
const SURGE_TOKENS = 5e9;
const SURGE_FACTOR = 20;
const MIN_SURGE_DAYS = 7;
const SURGE_WINDOW = 30;
const REWRITE_TOKENS = 5e9;

// Part of a reason, so one that was approved is asked again at every doubling.
const size = (value) => 2 ** Math.floor(Math.log2(value));

const dayTokens = ([, models]) => Object.values(models).reduce((sum, row) => sum + row[0], 0);
const dayOutput = ([, models]) => Object.values(models).reduce((sum, row) => sum + row[1], 0);

// The desk sees the whole account. Uploads may load older months out of order.
export function surgeBaseline(days, date) {
  const values = days.filter(day => day.date < date && day.tokens > 0)
    .sort((a, b) => a.date < b.date ? 1 : -1).slice(0, SURGE_WINDOW)
    .map(day => day.tokens).sort((a, b) => a - b);
  if (values.length < MIN_SURGE_DAYS) return null;
  const middle = Math.floor(values.length / 2);
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}

const dailyTotals = merged => [...merged].map(([date, day]) => ({ date, tokens: dayTokens(day) }));

// merged: Map(date -> day) for the loaded days. changed: dates this upload altered.
// total: the account's lifetime tokens. rewritten: { before, after } tokens for changed device days over a week old that already had a record.
export async function reviewReasons({ merged, changed, rewritten, today, total, missingMonths, readMonth }) {
  const reasons = [];
  // Only a possible surge needs more history. Fill gaps newest first, once per
  // month, until every candidate has enough more recent days to ignore the rest.
  const candidates = [...changed].filter(date => merged.has(date) && dayTokens(merged.get(date)) > SURGE_TOKENS).sort();
  const history = candidates.length ? dailyTotals(merged) : [];
  for (const month of candidates.length ? missingMonths.sort().reverse() : []) {
    // A today-only replacement can still need the earlier days of this
    // month. surgeBaseline ignores the stored copy of today itself.
    const next = candidates.find(date => date.slice(0, 7) >= month);
    if (!next) continue;
    const newer = history.filter(day => day.tokens > 0 && day.date < next && day.date.slice(0, 7) > month);
    if (newer.length >= SURGE_WINDOW) continue;
    history.push(...dailyTotals(await readMonth(month)));
  }
  for (const date of changed) {
    const day = merged.get(date);
    if (!day) continue;
    const tokens = dayTokens(day);
    const output = dayOutput(day);
    if (tokens > MAX_DAY_TOKENS) reasons.push(`limit:${date}:${size(tokens / MAX_DAY_TOKENS)}`);
    if (output > MAX_DAY_OUTPUT || tokens > OUTPUT_HEAVY_TOKENS && output > tokens / 2) reasons.push(`output:${date}:${size(output / MAX_DAY_OUTPUT)}`);
    if (tokens > SURGE_TOKENS) {
      const usual = surgeBaseline(history, date);
      if (usual !== null && tokens > SURGE_FACTOR * usual) reasons.push(`surge:${date}:${size(tokens / SURGE_TOKENS)}`);
    }
  }
  if (total >= HIGH_TOTAL_TOKENS) reasons.push(`total:${size(total / HIGH_TOTAL_TOKENS)}`);
  const growth = rewritten.after - rewritten.before;
  if (growth > REWRITE_TOKENS && growth > rewritten.before) reasons.push(`rewrite:${today}:${size(growth / REWRITE_TOKENS)}`);
  return reasons;
}

// What a reason watches, without its size. A rewrite's date is only the day it was
// seen, so a later upload is the same reason and waits for the approved size to double.
function subject(reason) {
  const [kind, ...parts] = reason.split(':');
  return kind === 'rewrite' ? kind : [kind, ...parts.slice(0, -1)].join(':');
}

// Whether `one` is about the same thing as `other` and at least as large.
function covers(one, other) {
  return subject(one) === subject(other)
    && Number(one.split(':').at(-1)) >= Number(other.split(':').at(-1));
}

// The reasons an account is held for once `found` is added, each at its largest, without what was approved.
export function holdFor(reasons, approved, found) {
  return found.reduce((held, reason) => [...held, ...approved].some(other => covers(other, reason)) ? held
    : [...held.filter(other => !covers(reason, other)), reason], reasons);
}
