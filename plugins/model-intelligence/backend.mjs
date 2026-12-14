import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { dates, models } from './snapshot.mjs';
import { maxBytes, validateFeed } from './feed.mjs';

const url = 'https://raw.githubusercontent.com/Javis603/token-monitor/model-data/v1.json';
const hour = 3600000;

async function download(request, signal) {
  const response = await request(url, { redirect:'error', signal, cache:'no-store', credentials:'omit' });
  if (!response.ok || !response.body) throw Error('Snapshot unavailable');
  let bytes = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw Error('Oversized snapshot');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export async function createBackend({ dataDirectory }, request = fetch, now = Date.now) {
  const file = join(dataDirectory, 'models-v1.json');
  const controller = new AbortController();
  let history = [];
  let current = { feed:{ ...dates, models, generatedAt:0 }, checkedAt:0 };
  try {
    const saved = JSON.parse(await readFile(file, 'utf8'));
    validateFeed(saved.feed, current.feed);
    if (Number.isSafeInteger(saved.checkedAt) && saved.checkedAt > 0 && saved.checkedAt <= now()) {
      current = {feed:saved.feed, checkedAt:saved.checkedAt};
      if (Array.isArray(saved.history)) {
        for (const item of saved.history.slice(-89)) {
          validateFeed(item,history.at(-1));
          if (item.generatedAt < current.feed.generatedAt) history.push(item);
        }
      }
    }
  } catch { /* Missing, corrupt or older cache. Start with the packaged scores. */ }
  let pending;
  let retryAt = 0;
  async function refresh() {
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
      const feed = validateFeed(await download(request, signal), current.feed);
      const next = { feed, checkedAt:now() };
      // Keep the last observed publication per UTC day. Never retain usage data.
      const prior = current.feed;
      const day = stamp => Math.floor(stamp / 86400000);
      const archive = prior.generatedAt && day(prior.generatedAt) < day(feed.generatedAt)
        ? [...history, prior].slice(-89) : history;
      await writeFile(file + '.tmp', JSON.stringify({...next,history:archive}), { mode:0o600 });
      await rename(file + '.tmp', file);
      history = archive;
      current = next;
      retryAt = 0;
    } catch {
      retryAt = now() + hour / 4;
    }
    return { ...current, failed:!!retryAt };
  }
  return {
    async call(method, args) {
      if (method === 'history') {
        return [...history,current.feed].flatMap(snapshot => {
          const row = snapshot.models.find(item => item.id === args?.id && item.slug === args?.slug);
          return row ? [{day:snapshot.generatedAt ? new Date(snapshot.generatedAt).toISOString().slice(0,10) : snapshot.priceDate,
            input:row.input,output:row.output,intelligence:row.intelligence,engineering:row.engineering,ui:row.ui}] : [];
        });
      }
      if (method === 'cached') return current;
      if (method !== 'check' && method !== 'refresh') throw Error('Unknown snapshot operation');
      if (pending) return pending;
      const nextCheck = retryAt || (current.checkedAt ? current.checkedAt + hour : 0);
      if (method === 'check' && now() < nextCheck) {
        return { ...current, failed:!!retryAt };
      }
      pending = refresh().finally(() => { pending = undefined; });
      return pending;
    },
    dispose() { controller.abort(); }
  };
}
export const activate = context => createBackend(context);
