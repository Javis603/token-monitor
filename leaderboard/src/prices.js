import leaderboardModel from '../../src/shared/leaderboardModel.js';
import { fetchCatalog, nextList } from './priceList.js';
import deployed from './prices.json' with { type: 'json' };

const { resolveModelKey } = leaderboardModel;

// Models without a public price that tools name the same for everyone. Each gets a row of its
// own, at the cost the App reported. Add only names a tool gives by itself, never one a person
// can type: whatever is listed here leaves their computer.
const TOOL_MODELS = {
  'codex-auto-review': 'codex-auto-review',
  'swe-2': 'swe-2', 'swe-2-flash': 'swe-2-flash', 'swe-2-1': 'swe-2.1',
  'grok-bot': 'grok-bot', 'grok-bot-automation': 'grok-bot', 'grok-bot-cua': 'grok-bot', 'grok-bot-knowledge-work': 'grok-bot'
};

// The list in use: the newer of the deployed one and the one the daily job stored.
// Prices are read without waiting, so figures and the revision they carry always match.
let list;

function use(next) {
  const prices = new Map(Object.entries(next.models));
  list = { ...next, prices, names: { ...TOOL_MODELS, ...Object.fromEntries([...prices].map(([key, [name]]) => [key, name])) } };
}
use(deployed);

// Call before anything that prices usage. Another isolate may have stored a newer list.
export async function loadPrices(db) {
  const stored = await db.prepare('SELECT updated, CASE WHEN updated <> ? THEN data END AS data FROM prices')
    .bind(list.updated).first();
  const newer = stored?.updated > deployed.updated;
  if (newer ? stored.data : list.updated !== deployed.updated) use(newer ? JSON.parse(stored.data) : deployed);
}

// Runs once a day. A failure leaves the list as it is until the next day.
export async function updatePrices(db, now) {
  await loadPrices(db);
  const next = await nextList(list, await fetchCatalog(), now);
  await db.prepare(`INSERT INTO prices (id, updated, data) VALUES (1, ?, ?)
    ON CONFLICT (id) DO UPDATE SET updated = excluded.updated, data = excluded.data`)
    .bind(next.updated, JSON.stringify(next)).run();
}

// Change the suffix with TOOL_MODELS or the rules in modelCost(), so existing accounts are counted again.
export const priceRev = () => `${list.rev}.5`;
export const modelNames = () => list.names;

const publicKey = (name) => resolveModelKey(name, key => Object.hasOwn(list.names, key));

// Returns [display name, input, output, cache read, cache write, then the dearest price of
// each] in micro-USD per million tokens, or null when no public price is known.
export function priceFor(name) {
  return list.prices.get(publicKey(name)) || null;
}

// The name a model is shown by, or '' when it may be private.
export const publicName = (name) => list.names[publicKey(name)] || '';
