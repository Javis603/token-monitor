// Signs that an account needs a person to look at it. Usage comes from the user's
// own computer and cannot be proven, so these only hold an account back for review.
// Starting values; tune them during the beta.
const MAX_DAY_TOKENS = 500e9;
const MAX_DAY_OUTPUT = 10e9;
const OUTPUT_HEAVY_TOKENS = 1e9;
const SURGE_TOKENS = 5e9;
const SURGE_FACTOR = 20;
const SURGE_HISTORY_DAYS = 7;
const REWRITE_TOKENS = 5e9;

const dayTokens = ([, models]) => Object.values(models).reduce((sum, row) => sum + row[0], 0);
const dayOutput = ([, models]) => Object.values(models).reduce((sum, row) => sum + row[1], 0);

// merged: Map(date -> day) for the loaded months. changed: dates this upload altered.
// rewritten: { before, after } tokens of days over a week old on known devices.
export function reviewReasons({ merged, changed, rewritten, today }) {
  const reasons = [];
  const history = [...merged].map(([date, day]) => [date, dayTokens(day)]);
  for (const date of changed) {
    const day = merged.get(date);
    if (!day) continue;
    const tokens = dayTokens(day);
    const output = dayOutput(day);
    if (tokens > MAX_DAY_TOKENS || output > MAX_DAY_OUTPUT) reasons.push(`limit:${date}`);
    if (tokens > OUTPUT_HEAVY_TOKENS && output > tokens / 2) reasons.push(`output:${date}`);
    const earlier = history.filter(([other]) => other < date).map(([, value]) => value).sort((a, b) => a - b);
    if (tokens > SURGE_TOKENS && earlier.length >= SURGE_HISTORY_DAYS
      && tokens > SURGE_FACTOR * earlier[Math.floor(earlier.length / 2)]) reasons.push(`surge:${date}`);
  }
  const growth = rewritten.after - rewritten.before;
  if (growth > REWRITE_TOKENS && growth > rewritten.before) reasons.push(`rewrite:${today}`);
  return reasons;
}
