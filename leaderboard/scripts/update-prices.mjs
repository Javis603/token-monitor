// Builds src/prices.json from LiteLLM's public price list, preferring the price
// the model's own publisher charges over resellers.
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import leaderboardModel from '../../src/shared/leaderboardModel.js';

const { modelKey } = leaderboardModel;
const SOURCE = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
const PUBLISHERS = ['openai', 'anthropic', 'gemini', 'vertex_ai-language-models', 'xai', 'deepseek', 'zai',
  'moonshot', 'minimax', 'mistral', 'dashscope', 'xiaomi_mimo', 'meta', 'cohere_chat', 'openrouter'];
const MODES = new Set(['chat', 'responses', 'completion']);

const catalog = process.argv[2]
  ? JSON.parse(await readFile(process.argv[2], 'utf8'))
  : await (await fetch(SOURCE)).json();

const candidates = new Map();
for (const [name, entry] of Object.entries(catalog)) {
  if (!MODES.has(entry.mode) || !(entry.input_cost_per_token > 0) || !(entry.output_cost_per_token > 0)) continue;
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

const micro = (perToken) => Math.round(perToken * 1e12);
const models = {};
for (const key of [...candidates.keys()].sort()) {
  const list = candidates.get(key);
  const best = Math.min(...list.map(item => item.order));
  const ranked = list.filter(item => item.order === best);
  // Several resellers and no publisher: take the middle price of the listings
  // that also price cache reads, which dominate coding-agent usage.
  const cached = ranked.filter(item => item.entry.cache_read_input_token_cost > 0);
  const pool = (cached.length ? cached : ranked)
    .sort((a, b) => a.entry.input_cost_per_token - b.entry.input_cost_per_token || a.name.length - b.name.length);
  const { name, entry } = pool[Math.floor((pool.length - 1) / 2)];
  const input = entry.input_cost_per_token;
  models[key] = [
    name.replace(/^.*\//, '').replace(/^(?:[a-z]+\.)+(?=[a-z]{2})/, '').replace(/-preview$/, key.endsWith('-preview') ? '-preview' : '').replace(/[@:].*$/, '').replace(/-20\d{2}-?\d{2}-?\d{2}(?:-v\d+)?$/, '').toLowerCase(),
    micro(input), micro(entry.output_cost_per_token),
    micro(entry.cache_read_input_token_cost ?? input), micro(entry.cache_creation_input_token_cost ?? input)
  ];
}

const rev = createHash('sha256').update(JSON.stringify(models)).digest('hex').slice(0, 12);
const lines = Object.entries(models).map(([key, value]) => `    ${JSON.stringify(key)}: ${JSON.stringify(value)}`);
await writeFile(new URL('../src/prices.json', import.meta.url),
  `{\n  "source": ${JSON.stringify(SOURCE)},\n  "rev": "${rev}",\n  "models": {\n${lines.join(',\n')}\n  }\n}\n`);
console.log(`${lines.length} models, revision ${rev}`);
