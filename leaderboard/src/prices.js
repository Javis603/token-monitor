import leaderboardModel from '../../src/shared/leaderboardModel.js';
import table from './prices.json' with { type: 'json' };

const { resolveModelKey } = leaderboardModel;

const PRICES = new Map(Object.entries(table.models));

// Change the suffix with the rules in modelCost(), so existing accounts are priced again.
export const PRICE_REV = `${table.rev}.2`;
export const MODEL_NAMES = Object.fromEntries([...PRICES].map(([key, [name]]) => [key, name]));

// Returns [display name, input, output, cache read, cache write] with prices in
// micro-USD per million tokens, or null when no public price is known.
export function priceFor(name) {
  return PRICES.get(resolveModelKey(name, key => PRICES.has(key))) || null;
}
