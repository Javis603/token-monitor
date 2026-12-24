// Refreshes src/prices.json, the list the service starts from. Someone reads this
// change before it is deployed, so a price that jumped does not wait here.
import { readFile, writeFile } from 'node:fs/promises';
import { fetchCatalog, nextList } from '../src/priceList.js';

const file = new URL('../src/prices.json', import.meta.url);
const catalog = process.argv[2] ? JSON.parse(await readFile(process.argv[2], 'utf8')) : await fetchCatalog();
const { updated, rev, models } = await nextList(JSON.parse(await readFile(file, 'utf8')), catalog, Date.now(), 1);

const lines = Object.entries(models).map(([key, value]) => `    ${JSON.stringify(key)}: ${JSON.stringify(value)}`);
await writeFile(file, `{\n  "updated": "${updated}",\n  "rev": "${rev}",\n  "models": {\n${lines.join(',\n')}\n  }\n}\n`);
console.log(`${lines.length} models, revision ${rev}`);
