import table from './prices.json' with { type: 'json' };

export const PRICE_REV = table.rev;

const EFFORT_SUFFIX = /-(?:none|minimal|low|medium|high|xhigh|max|thinking|preview|latest|default)$/;

// One spelling per model: provider paths, dots, dates and version tags vary by tool.
export function modelKey(name) {
  return String(name).toLowerCase()
    .replace(/^.*\//, '')
    .replace(/[@:].*$/, '')
    .replace(/^(?:[a-z]+\.)+(?=[a-z])/, '')
    .replace(/[._\s]+/g, '-')
    .replace(/-v\d+$/, '')
    .replace(/-(?:20\d{6}|20\d{2}-\d{2}-\d{2})$/, '')
    .replace(/^([a-z]+)-\1-/, '$1-');
}

// Returns [display name, input, output, cache read, cache write] with prices in
// micro-USD per million tokens, or null when no public price is known.
export function priceFor(name) {
  let key = modelKey(name);
  for (;;) {
    if (Object.hasOwn(table.models, key)) return table.models[key];
    const shorter = key.replace(EFFORT_SUFFIX, '');
    if (shorter === key) return null;
    key = shorter;
  }
}
