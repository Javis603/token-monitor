import leaderboardModel from '../../src/shared/leaderboardModel.js';
import table from './prices.json' with { type: 'json' };

const { resolveModelKey } = leaderboardModel;

// Routing names no price list carries, priced as the model tokscale picks for them so
// the board agrees with the App. When tokscale changes its choice, change it here too:
// `tokscale pricing explain --json` shows the model it matched.
const STANDS_FOR = {
  'codex-auto-review': 'gpt-5-1-codex-mini',
  'gemini-pro-default': 'gemini-3-1-pro'
};
const PRICES = new Map([
  ...Object.entries(table.models),
  ...Object.entries(STANDS_FOR).map(([key, model]) => [key, [key, ...(table.models[model] || []).slice(1)]])
]);

export const PRICE_REV = `${table.rev}.1`;
export const MODEL_NAMES = Object.fromEntries([...PRICES].map(([key, [name]]) => [key, name]));

// Returns [display name, input, output, cache read, cache write] with prices in
// micro-USD per million tokens, or null when no public price is known.
export function priceFor(name) {
  return PRICES.get(resolveModelKey(name, key => PRICES.has(key))) || null;
}
