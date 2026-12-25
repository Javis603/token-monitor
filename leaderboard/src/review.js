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
const SURGE_HISTORY_DAYS = 7;
const REWRITE_TOKENS = 5e9;

// Part of a reason, so one that was approved is asked again at every doubling.
const size = (value) => 2 ** Math.floor(Math.log2(value));

const dayTokens = ([, models]) => Object.values(models).reduce((sum, row) => sum + row[0], 0);
const dayOutput = ([, models]) => Object.values(models).reduce((sum, row) => sum + row[1], 0);

// merged: Map(date -> day) for the loaded months. changed: dates this upload altered.
// total: the account's lifetime tokens. rewritten: { before, after } tokens of days over a week old on known devices.
export function reviewReasons({ merged, changed, rewritten, today, total }) {
  const reasons = [];
  const history = [...merged].map(([date, day]) => [date, dayTokens(day)]);
  for (const date of changed) {
    const day = merged.get(date);
    if (!day) continue;
    const tokens = dayTokens(day);
    const output = dayOutput(day);
    if (tokens > MAX_DAY_TOKENS || output > MAX_DAY_OUTPUT) reasons.push(`limit:${date}:${size(Math.max(tokens / MAX_DAY_TOKENS, output / MAX_DAY_OUTPUT))}`);
    if (tokens > OUTPUT_HEAVY_TOKENS && output > tokens / 2) reasons.push(`output:${date}:${size(tokens / OUTPUT_HEAVY_TOKENS)}`);
    const earlier = history.filter(([other]) => other < date).map(([, value]) => value).sort((a, b) => a - b);
    if (tokens > SURGE_TOKENS && earlier.length >= SURGE_HISTORY_DAYS
      && tokens > SURGE_FACTOR * earlier[Math.floor(earlier.length / 2)]) reasons.push(`surge:${date}:${size(tokens / SURGE_TOKENS)}`);
  }
  if (total >= HIGH_TOTAL_TOKENS) reasons.push(`total:${size(total / HIGH_TOTAL_TOKENS)}`);
  const growth = rewritten.after - rewritten.before;
  if (growth > REWRITE_TOKENS && growth > rewritten.before) reasons.push(`rewrite:${today}:${size(growth / REWRITE_TOKENS)}`);
  return reasons;
}

// Whether `one` is about the same thing as `other` and at least as large.
function covers(one, other) {
  const [[about, large], [same, small]] = [one, other].map(reason => [reason.slice(0, reason.lastIndexOf(':')), Number(reason.split(':').at(-1))]);
  return about === same && large >= small;
}

// The reasons an account is held for once `found` is added, each at its largest, without what was approved.
export function holdFor(reasons, approved, found) {
  return found.reduce((held, reason) => [...held, ...approved].some(other => covers(other, reason)) ? held
    : [...held.filter(other => !covers(reason, other)), reason], reasons);
}
