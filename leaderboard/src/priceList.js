// Builds the service's price list from LiteLLM's public one, preferring the price the
// model's own publisher charges over resellers. The daily job and
// scripts/update-prices.mjs share it.
import leaderboardModel from '../../src/shared/leaderboardModel.js';
import { sha256 } from './http.js';

const { modelKey } = leaderboardModel;
const SOURCE = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
const PUBLISHERS = ['openai', 'anthropic', 'gemini', 'vertex_ai-language-models', 'xai', 'deepseek', 'zai',
  'moonshot', 'minimax', 'mistral', 'dashscope', 'xiaomi_mimo', 'meta', 'cohere_chat', 'openrouter'];
const MODES = new Set(['chat', 'responses', 'completion']);
const MODEL_NAME = /^[a-z0-9][\w.+-]{0,79}$/;
// USD per token. The dearest real price is 0.0006, so more is a price in another unit.
const TOO_DEAR = 0.002;
const JUMP = 3;
const LISTS_TO_CONFIRM = 3;

export async function fetchCatalog() {
  const response = await fetch(SOURCE, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Price list: HTTP ${response.status}`);
  return response.json();
}

const FIELDS = ['input_cost_per_token', 'output_cost_per_token', 'cache_read_input_token_cost', 'cache_creation_input_token_cost'];
const isPrice = (value) => typeof value === 'number' && value >= 0 && value < TOO_DEAR;
const micro = (perToken) => Math.round(perToken * 1e12);

// The dearest price for one kind of token: long requests, faster service and longer caches
// are fields that start with the plain price's name.
function dearest(entry, field, plain) {
  const prices = Object.entries(entry).filter(([name, value]) => name.startsWith(field) && isPrice(value)).map(([, value]) => value);
  const { fast } = entry.provider_specific_entry || {};
  return Math.min(Math.max(plain, ...prices) * (fast > 1 ? fast : 1), TOO_DEAR);
}

// Returns { key: [display name, input, output, cache read, cache write, then the dearest
// price of each] } in micro-USD per million tokens.
function buildModels(catalog) {
  const candidates = new Map();
  for (const [name, entry] of Object.entries(catalog)) {
    const { input_cost_per_token: input, output_cost_per_token: output } = entry;
    if (!MODES.has(entry.mode) || !isPrice(input) || !isPrice(output) || !input || !output) continue;
    const publisher = PUBLISHERS.indexOf(entry.litellm_provider);
    const key = modelKey(name);
    if (!candidates.has(key)) candidates.set(key, []);
    candidates.get(key).push({ name, entry, order: publisher < 0 ? PUBLISHERS.length : publisher });
  }

  // A publisher's preview listing beats a reseller's listing under the final name.
  for (const [key, list] of [...candidates]) {
    const official = list.filter(item => item.order < PUBLISHERS.length);
    const final = key.replace(/-preview$/, '');
    if (final === key || !official.length) continue;
    candidates.set(final, [...(candidates.get(final) || []), ...official]);
  }

  const models = {};
  for (const [key, list] of candidates) {
    const best = Math.min(...list.map(item => item.order));
    const ranked = list.filter(item => item.order === best);
    // Several resellers and no publisher: take the middle price of the listings
    // that also price cache reads, which dominate coding-agent usage.
    const cached = ranked.filter(item => item.entry.cache_read_input_token_cost > 0);
    const pool = (cached.length ? cached : ranked)
      .sort((a, b) => a.entry.input_cost_per_token - b.entry.input_cost_per_token || a.name.length - b.name.length);
    const { name, entry } = pool[Math.floor((pool.length - 1) / 2)];
    const label = name.replace(/^.*\//, '').replace(/^(?:[a-z]+\.)+(?=[a-z]{2})/, '')
      .replace(/-preview$/, key.endsWith('-preview') ? '-preview' : '').replace(/[@:].*$/, '')
      .replace(/-20\d{2}-?\d{2}-?\d{2}(?:-v\d+)?$/, '').toLowerCase();
    if (!MODEL_NAME.test(label)) continue;
    const input = entry.input_cost_per_token;
    const orInput = (value) => isPrice(value) ? value : input;
    const plain = [input, entry.output_cost_per_token,
      orInput(entry.cache_read_input_token_cost), orInput(entry.cache_creation_input_token_cost)];
    models[key] = [label, ...plain.map(micro), ...plain.map((price, index) => micro(dearest(entry, FIELDS[index], price)))];
  }
  return models;
}

const isJump = ([, ...before], [, ...after]) => before.some((price, index) =>
  Math.max(price, after[index]) > JUMP * Math.min(price, after[index]));

// The list that follows `current`. Nobody reads it before it counts, so a model that left
// LiteLLM's list keeps its last price, and a price that jumped waits in `held` until
// `lists` lists in a row have it, give or take less than another jump.
export async function nextList(current, catalog, now, lists = LISTS_TO_CONFIRM) {
  const fresh = buildModels(catalog);
  const known = Object.entries(current.models);
  if (Object.keys(fresh).length < known.length / 2) throw new Error('Price list: most models are missing');
  const held = {};
  for (const [key, row] of known) {
    if (fresh[key] && isJump(row, fresh[key])) {
      const last = current.held?.[key];
      const next = last?.row && !isJump(last.row, fresh[key]) ? { ...last, seen: last.seen + 1 } : { row: fresh[key], seen: 1 };
      if (next.seen >= lists) continue;
      held[key] = next;
    } else if (fresh[key]) continue;
    fresh[key] = row;
  }
  const models = Object.fromEntries(Object.entries(fresh).sort(([a], [b]) => a < b ? -1 : 1));
  return { updated: new Date(now).toISOString(), rev: (await sha256(JSON.stringify(models))).slice(0, 12), models, held };
}
