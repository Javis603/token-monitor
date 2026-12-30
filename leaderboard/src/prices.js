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
let list = deployed;
let names;

export function priceQuery(db) {
  const known = list.updated;
  const statement = db.prepare('SELECT updated, CASE WHEN updated <> ? THEN data END AS data FROM prices').bind(known);
  function apply(stored) {
    // A slower read must not undo a refresh. A fresh read can still see a deletion.
    const updated = stored?.updated ?? '';
    if (known !== list.updated && updated <= list.updated) return;
    const newer = updated > deployed.updated;
    if (newer ? !stored.data : list === deployed) return;
    list = newer ? JSON.parse(stored.data) : deployed;
    names = undefined;
  }
  return { statement, apply };
}

export async function loadPrices(db) {
  const query = priceQuery(db);
  query.apply(await query.statement.first());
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
// Only the model-names endpoint needs a second copy of the whole catalogue.
export function modelNames() {
  return names ??= { ...TOOL_MODELS, ...Object.fromEntries(Object.entries(list.models).map(([key, [name]]) => [key, name])) };
}

// One resolution supplies both the public label and the rates, including aliases.
export function modelInfo(name) {
  const key = resolveModelKey(name, id => Object.hasOwn(list.models, id) || Object.hasOwn(TOOL_MODELS, id));
  const price = Object.hasOwn(list.models, key) ? list.models[key] : null;
  return { name: price?.[0] || TOOL_MODELS[key] || '', price };
}

export const priceFor = name => modelInfo(name).price;
