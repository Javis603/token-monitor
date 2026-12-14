import { readFile, writeFile } from 'node:fs/promises';
import { maxBytes, validateFeed } from '../plugins/model-intelligence/feed.mjs';
import { dates, models as bundled } from '../plugins/model-intelligence/snapshot.mjs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const aliases = new Map([
  ['cohere/command-a-plus-05-2026', 'cohere/command-a-plus'],
  ['mistralai/mistral-medium-3.5-20260430', 'mistralai/mistral-medium-3-5'],
  ['anthropic/claude-4.5-haiku-20251001', 'anthropic/claude-haiku-4.5'],
]);

export function buildSnapshot(aa, arena, catalog, priceDate) {
  const prices = catalog.openrouter.models;
  const rows = new Map();
  function add(item, metric, value) {
    if (value == null) return;
    if (!Number.isFinite(value) || value < 0 || (metric !== 'ui' && value > 100)) throw Error('Invalid score');
    const slug = item.model_permaslug;
    // A dated MMDD release can coexist with a different release at the bare ID.
    const id = aliases.get(slug) ?? [slug, slug.replace(/-\d{4}(\d{4})$/, '-$1'), slug.replace(/-\d{8}$/, '')]
      .find(candidate => Object.hasOwn(prices, candidate));
    if (!id || id.includes(':') || !Object.hasOwn(prices, id)) return;
    const { name, cost } = prices[id];
    if (!name || typeof name !== 'string' || ![cost?.input, cost?.output].every(n => Number.isFinite(n) && n > 0)) return;
    const row = rows.get(id) ?? { id, name, slug, input: cost.input, output: cost.output };
    if (cost.cache_read != null) row.cacheRead = cost.cache_read;
    if (cost.cache_write != null) row.cacheWrite = cost.cache_write;
    if (row.slug !== slug) return; // Never join scores from different dated releases.
    if (row[metric] == null || value > row[metric]) {
      row[metric] = value;
      if (metric === 'ui') row.uiVariant = item.display_name;
    }
    rows.set(id, row);
  }
  for (const item of aa.data) {
    add(item, 'intelligence', item.intelligence_index);
    add(item, 'engineering', item.engineering_index);
  }
  for (const item of arena.data) {
    if (item.arena === 'models' && item.category === 'uicomponent') add(item, 'ui', item.elo);
  }
  const models = [...rows.values()].sort((a,b) => a.id.localeCompare(b.id, 'en'));
  for (const key of ['intelligence', 'engineering', 'ui']) {
    if (!models.some(row => row[key] != null)) throw Error('Missing data for ' + key);
  }
  const date = response => new Date(response.meta.as_of).toISOString().slice(0,10);
  return { aaDate: date(aa), uiDate: date(arena), priceDate, models };
}

async function load(source) {
  if (process.argv[2]) return JSON.parse(await readFile(join(process.argv[2], source + '.json'), 'utf8'));
  const pricing = source === 'catalog';
  const response = await fetch(pricing ? 'https://models.dev/api.json'
    : 'https://openrouter.ai/api/v1/benchmarks?source=' + source, {
    redirect: 'error', signal: AbortSignal.timeout(30000),
    headers: pricing ? {} : { Authorization: 'Bearer ' + process.env.OPENROUTER_API_KEY }
  });
  if (!response.ok) throw Error(source + ' HTTP ' + response.status);
  return response.json();
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (!process.argv[2] && !process.env.OPENROUTER_API_KEY) throw Error('Set OPENROUTER_API_KEY');
  const snapshot = buildSnapshot(await load('artificial-analysis'), await load('design-arena'),
    await load('catalog'), process.argv[3] ?? new Date().toISOString().slice(0,10));
  const feed = validateFeed({ schema:1, generatedAt:Date.now(), ...snapshot }, { ...dates, models:bundled });
  if (process.env.MODEL_FEED_PREVIOUS) {
    const previous = JSON.parse(await readFile(process.env.MODEL_FEED_PREVIOUS, 'utf8'));
    validateFeed(feed, previous);
    if (JSON.stringify({ ...feed, generatedAt:0 }) === JSON.stringify({ ...previous, generatedAt:0 })) {
      console.log('Scores, rates and source dates unchanged');
      process.exit(0);
    }
  }
  const output = JSON.stringify(feed) + '\n';
  if (Buffer.byteLength(output) > maxBytes) throw Error('Feed exceeds plugin download limit');
  await writeFile(process.env.MODEL_FEED_OUTPUT || 'v1.json', output);
}
