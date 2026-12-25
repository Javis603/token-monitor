// A data-only contract shared by the publisher and the plugin backend.
export const maxBytes = 1024 * 1024;
const text = value => typeof value === 'string' && value.trim() && value.length <= 256;
const metrics = ['intelligence','engineering','ui'];

// Publishers compare adjacent releases. Clients may skip releases, so they
// check coverage against the bundled models while still rejecting rollbacks.
export function validateFeed(feed, previous, baseline = previous?.models) {
  if (feed?.schema !== 1 || !Number.isSafeInteger(feed.generatedAt) || feed.generatedAt <= 0 || !Number.isFinite(new Date(feed.generatedAt).getTime()) ||
      feed.generatedAt < (previous?.generatedAt ?? 0) || !Array.isArray(feed.models) || !feed.models.length) {
    throw Error('Invalid or obsolete model snapshot');
  }
  for (const key of ['aaDate','uiDate','priceDate']) {
    const day = feed[key];
    if (typeof day !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(day) ||
        new Date(day).toISOString().slice(0,10) !== day || day < previous?.[key]) throw Error('Invalid snapshot date');
  }
  const ids = new Set();
  for (const row of feed.models) {
    if (!text(row?.id) || !text(row.name) || !text(row.slug) || ids.has(row.id) ||
        ![row.input,row.output].every(n => Number.isFinite(n) && n > 0 && n <= 1e9) ||
        !metrics.some(key => row[key] != null) || (row.uiVariant != null && !text(row.uiVariant))) throw Error('Invalid model');
    for (const rate of [row.cacheRead,row.cacheWrite]) {
      if (rate != null && (!Number.isFinite(rate) || rate < 0 || rate > 1e9)) throw Error('Invalid cache rate');
    }
    ids.add(row.id);
    for (const key of metrics) {
      const value = row[key];
      if (value != null && (!Number.isFinite(value) || value < 0 || value > (key === 'ui' ? 10000 : 100))) throw Error('Invalid score');
    }
  }
  for (const key of metrics) {
    const count = rows => rows.filter(row => row[key] != null).length;
    if (!count(feed.models) || (baseline && count(feed.models) < count(baseline) / 2)) throw Error('Incomplete leaderboard');
  }
  return feed;
}
