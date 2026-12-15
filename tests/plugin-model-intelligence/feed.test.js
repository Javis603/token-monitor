// @ts-check
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { models } = require('../../plugins/model-intelligence/snapshot.mjs');
test('snapshot uses catalog prices, retains best UI variant and skips unmatched scores', async () => {
  const { buildSnapshot } = await import('../../scripts/update-model-intelligence.mjs');
  const meta = {as_of:'2026-12-13T12:00:00Z'};
  const item = {model_permaslug:'test/alpha-20261001',arena:'models',category:'uicomponent'};
  const aa = {meta,data:[{...item, intelligence_index:55,engineering_index:0,pricing:{prompt:'999'}},
    {model_permaslug:'test/other',intelligence_index:99}]};
  const arena = {meta,data:[{...item,elo:1100,display_name:'max'}, {...item,elo:900},
    {...item,category:'website',elo:2000}]};
  const catalog = {openrouter:{models:{'test/alpha':{name:'Alpha',cost:{input:1,output:3}}}}};
  const snapshot = buildSnapshot(aa,arena,catalog,'2026-12-14');
  assert.deepEqual(snapshot.models,[{id:'test/alpha',name:'Alpha',slug:item.model_permaslug,
    input:1,output:3,intelligence:55,engineering:0,ui:1100,uiVariant:'max'}]);
  assert.throws(() => buildSnapshot(aa,{meta,data:[]},catalog,'2026-12-14'),/Missing data/);
});

test('a dated price wins over a bare ID for a separate release', async () => {
  const { buildSnapshot } = await import('../../scripts/update-model-intelligence.mjs');
  const meta = {as_of:'2026-12-13T12:00:00Z'};
  const dated = {model_permaslug:'lab/alpha-20260731',arena:'models',category:'uicomponent',elo:1230};
  const older = {...dated,model_permaslug:'lab/alpha-20260423',elo:1200};
  const entry = {name:'Alpha',cost:{input:1,output:2}};
  const { models: result } = buildSnapshot({meta,data:[{...older,intelligence_index:50,engineering_index:55}]},
    {meta,data:[dated,older]}, {openrouter:{models:{'lab/alpha':entry,'lab/alpha-0731':{...entry,cost:{input:2,output:3}}}}}, '2026-12-14');
  assert.deepEqual(result.map(r=>[r.id,r.input,r.ui]),[['lab/alpha',1,1200],['lab/alpha-0731',2,1230]]);
});

test('model feed coalesces downloads, caches offline, and lets a manual check bypass the hour', async t => {
  const { createBackend } = await import('../../plugins/model-intelligence/backend.mjs');
  const { dates } = await import('../../plugins/model-intelligence/snapshot.mjs');
  const fs = require('node:fs');
  const dataDirectory = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'mi-feed-'));
  t.after(() => fs.rmSync(dataDirectory, {recursive:true,force:true}));
  let clock = Date.now(), calls = 0;
  const good = { schema:1, generatedAt:clock, ...dates, models };
  let result = good;
  /** @type {typeof fetch} */
  const request = async () => {
    calls++;
    return Response.json(result);
  };
  const start = () => createBackend({dataDirectory}, request, () => clock);
  let backend = await start();
  assert.equal((await backend.call('cached')).checkedAt,0);
  await Promise.all([backend.call('check'),backend.call('refresh')]);
  assert.equal(calls,1);
  backend.dispose();
  backend = await start();
  assert.equal((await backend.call('check')).checkedAt,clock);
  assert.equal(calls,1);
  for (const bad of [{schema:2},{generatedAt:Number.MAX_SAFE_INTEGER},{generatedAt:clock-1},{models:[]},{models:[...models,models[0]]},
    {priceDate:'<img>'},{models:[{...models[0],input:-1},...models.slice(1)]}]) {
    result = {...good,...bad};
    const res = await backend.call('refresh');
    assert.ok(res.failed);
    assert.deepEqual(res.feed,good);
  }
  assert.equal(calls,8);
  clock += 15 * 60000 - 1;
  assert.equal((await backend.call('check')).failed,true);
  assert.equal(calls,8);
  // A failed manual refresh supersedes the previous success's one-hour TTL.
  clock += 1;
  result = {...good,generatedAt:clock};
  assert.equal((await backend.call('check')).feed.generatedAt,clock);
  assert.equal(calls,9);
  clock += 3600000 - 1;
  await backend.call('check');
  assert.equal(calls,9);
  clock += 1;
  await backend.call('check');
  assert.equal(calls,10);
  backend.dispose();
});

test('offline publisher emits changed rates only and rejects a partial upstream release', t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { spawnSync } = require('node:child_process');
  const { dates } = require('../../plugins/model-intelligence/snapshot.mjs');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'mi-publish-'));
  t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
  /** @param {string} name @param {unknown} data */
  const write = (name, data) => fs.writeFileSync(path.join(dir, name), JSON.stringify(data));
  const prices = Object.fromEntries(models.map(row => [row.id, {name:row.name, cost:{input:row.input,output:row.output}}]));
  const scores = models.map(row => ({model_permaslug:row.id, intelligence_index:row.intelligence, engineering_index:row.engineering}));
  /** @param {typeof scores} data */
  const aa = data => write('artificial-analysis.json', {meta:{as_of:dates.aaDate},data});
  aa(scores);
  write('design-arena.json', {meta:{as_of:dates.uiDate},data:models.map(row => ({
    model_permaslug:row.id, arena:'models', category:'uicomponent', elo:row.ui, display_name:row.uiVariant
  }))});
  /** @param {string} output @param {string} [previous] */
  const run = (output,previous = '') => {
    write('catalog.json', {openrouter:{models:prices}});
    return spawnSync(process.execPath, [path.resolve(__dirname,'../../scripts/update-model-intelligence.mjs'),dir,dates.priceDate],
      {cwd:dir,encoding:'utf8',env:{MODEL_FEED_OUTPUT:output,MODEL_FEED_PREVIOUS:previous}});
  };
  const first = run('first.json');
  assert.equal(first.status,0,first.stderr);
  assert.equal(run('same.json','first.json').status,0);
  assert.ok(!fs.existsSync(path.join(dir,'same.json')));
  prices[models[0].id].cost.input += 1;
  const changed = run('changed.json','first.json');
  assert.equal(changed.status,0,changed.stderr);
  /** @type {{models: {id:string, input:number}[]}} */
  const feed = JSON.parse(fs.readFileSync(path.join(dir,'changed.json'),'utf8'));
  assert.equal(feed.models.find(row => row.id === models[0].id)?.input,models[0].input + 1);
  aa(scores.slice(0,3));
  assert.match(run('broken.json','changed.json').stderr,/Incomplete leaderboard|Missing data/);
  assert.ok(!fs.existsSync(path.join(dir,'broken.json')));
});

test('history keeps one observation per publication day, survives restart and separates releases', async t => {
  const { createBackend } = await import('../../plugins/model-intelligence/backend.mjs');
  const { dates } = await import('../../plugins/model-intelligence/snapshot.mjs');
  const fs = require('node:fs');
  const dataDirectory = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'mi-observed-'));
  t.after(() => fs.rmSync(dataDirectory, {recursive:true,force:true}));
  const first = models[0];
  /** @type {typeof fetch} */
  const request = async () => Response.json(snapshot);
  const start = () => createBackend({dataDirectory}, request);
  let snapshot = {schema:1,generatedAt:Date.UTC(2026,11,15),...dates,models};
  let backend = await start();
  for (const hours of [0,6,24,48]) {
    snapshot = {...snapshot,generatedAt:Date.UTC(2026,11,15,hours),models:[{...first,input:1+hours},...models.slice(1)]};
    assert.equal((await backend.call('refresh')).failed,false);
  }
  snapshot = {...snapshot,models:[{...first,cacheRead:-1},...models.slice(1)]};
  assert.equal((await backend.call('refresh')).failed,true);
  backend.dispose();
  backend = await start();
  /** @type {{input:number}[]} */
  const history = await backend.call('history',first);
  assert.deepEqual(history.map(r=>r.input),[7,25,49]);
  assert.deepEqual(await backend.call('history',{...first,slug:'other'}),[]);
  backend.dispose();
});

test('a failed manual refresh retains its original retry deadline across tab switches', async t => {
  const { createBackend } = await import('../../plugins/model-intelligence/backend.mjs');
  const { dates } = await import('../../plugins/model-intelligence/snapshot.mjs');
  const fs = require('node:fs');
  const dataDirectory = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'mi-retry-'));
  t.after(() => fs.rmSync(dataDirectory,{recursive:true,force:true}));
  const startTime = Date.UTC(2026,11,16);
  let clock = startTime, calls = 0;
  /** @type {typeof fetch} */
  const request = async () => {
    if (++calls === 2) throw Error('offline');
    return Response.json({schema:1,generatedAt:clock,...dates,models});
  };
  const start = () => createBackend({dataDirectory}, request, () => clock);
  let backend = await start();
  await backend.call('check');
  clock += 60000;
  assert.ok((await backend.call('refresh')).failed);
  backend.dispose();
  clock += 60000;
  backend = await start();
  const waiting = await backend.call('check');
  assert.equal(waiting.checkedAt,startTime);
  assert.equal(waiting.failed,true);
  assert.equal(waiting.retryAt,startTime + 16 * 60000);
  assert.equal(calls,2);
  clock = waiting.retryAt;
  assert.equal((await backend.call('check')).checkedAt,clock);
  backend.dispose();
  backend = await start();
  assert.equal((await backend.call('check')).failed,false);
  assert.equal(calls,3);
  backend.dispose();
});

test('skipping an intermediate publication does not strand the client or lose history', async t => {
  const { createBackend } = await import('../../plugins/model-intelligence/backend.mjs');
  const { validateFeed } = await import('../../plugins/model-intelligence/feed.mjs');
  const { dates } = await import('../../plugins/model-intelligence/snapshot.mjs');
  const fs = require('node:fs');
  const dataDirectory = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'mi-gap-'));
  t.after(() => fs.rmSync(dataDirectory,{recursive:true,force:true}));
  /** @param {number} count @param {number} day */
  function publication(count,day) {
    return {schema:1,...dates,generatedAt:Date.UTC(2026,11,day),models:models.map((row,i) =>
      ({...row,engineering:50,intelligence:i<count ? 60 : null}))};
  }
  const first = publication(90,16), middle = publication(50,17), latest = publication(44,18);
  validateFeed(middle,first);
  validateFeed(latest,middle);
  assert.throws(()=>validateFeed(latest,first), /Incomplete/);
  let feed = first;
  /** @type {typeof fetch} */
  const request = async () => Response.json(feed);
  const start = () => createBackend({dataDirectory}, request);
  let backend = await start();
  await backend.call('check');
  feed = latest;
  assert.equal((await backend.call('refresh')).failed,false);
  feed = {...latest,generatedAt:latest.generatedAt+1,priceDate:'2000-01-01'};
  assert.ok((await backend.call('refresh')).failed);
  feed = middle;
  assert.ok((await backend.call('refresh')).failed);
  backend.dispose();
  backend = await start();
  assert.equal((await backend.call('cached')).feed.generatedAt,latest.generatedAt);
  assert.equal((await backend.call('history',models[0])).length,2);
  backend.dispose();
});
