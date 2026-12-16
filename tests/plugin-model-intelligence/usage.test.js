'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { matchedUsage, watchUsage } = require('../../plugins/model-intelligence/usage.mjs');

test('usage joins exact model and release aliases without guessing ambiguous IDs', () => {
  const entries = [{id:'one/a',slug:'one/a-2026',name:'Alpha'}, {id:'two/a',name:'Other'}];
  const usage = [['a',999],['one/a',1],['A-2026',2],['alpha',3],['two/a',0],['a-2025',10]]
    .map(([model,totalTokens]) => ({model,totalTokens}));
  assert.deepEqual([...matchedUsage(entries,usage)], [['one/a',6]]);
});

test('usage matches hyphenated minor versions, [1m] context, and gateway aliases', () => {
  const entries = [
    { id: 'anthropic/claude-fable-5.2', slug: 'anthropic/claude-fable-5.2-20261109', name: 'Claude Fable 5.2' },
    { id: 'anthropic/claude-haiku-4.5', slug: 'anthropic/claude-4.5-haiku-20251001', name: 'Claude Haiku 4.5 (latest)' },
    { id: 'google/gemini-4-neon', slug: 'google/gemini-4-neon-20261118', name: 'Gemini 4 Neon' },
    { id: 'deepseek/deepseek-v3.2', slug: 'deepseek/deepseek-v3.2-20251201', name: 'DeepSeek V3.2' }
  ];
  const usage = [
    ['claude-fable-5-2', 100],
    ['claude-fable-5-2-20261109', 200],
    ['claude-fable-5-2[1m]', 300],
    ['us.anthropic.claude-fable-5-2-20261109-v1:0', 400],
    ['openrouter/anthropic/claude-fable-5.2', 500],
    ['claude-fable-5-1', 999],
    ['claude-haiku-4-5-20251001', 50],
    ['models/gemini-4-neon', 60],
    ['deepseek/deepseek-v3.2:free', 70]
  ].map(([model, totalTokens]) => ({ model, totalTokens }));
  assert.deepEqual([...matchedUsage(entries, usage)], [
    ['anthropic/claude-fable-5.2', 1500],
    ['anthropic/claude-haiku-4.5', 50],
    ['google/gemini-4-neon', 60],
    ['deepseek/deepseek-v3.2', 70]
  ]);
});

test('usage never widens missing devices or unsupported periods to all devices', async () => {
  const states = [];
  let calls = 0;
  const data = { subscribe() { calls++; } };
  for (const period of ['last90','month']) {
    watchUsage(data,{period,getDeviceFilter:async () => { throw Error('missing'); }},s => states.push(s));
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(states,['unavailable','unavailable']);
  assert.equal(calls,0);
});

test('usage pages keep device scope and ignore a late response after an invalidation', async () => {
  const results = [];
  let emit, finish, stopped = false;
  const page = (model,hasMore=false) => ({availability:'available',rows:[{model}],pageInfo:{hasMore,nextCursor:'next'}});
  const data = {
    async subscribe(query,callback) {
      emit = callback;
      callback({type:'snapshot',value:page('first',true)});
      return () => { stopped = true; };
    },
    async query(query) {
      assert.equal(query.filter.deviceId,'device');
      if (query.page.cursor) return new Promise(resolve => { finish = resolve; });
      return page('latest');
    }
  };
  const stop = watchUsage(data,{period:'today',getDeviceFilter:async () => ({deviceId:'device'})},
    (state,rows) => results.push([state,rows]));
  await new Promise(resolve => setImmediate(resolve));
  emit({type:'invalidate',refetch:true});
  finish(page('late'));
  await new Promise(resolve => setImmediate(resolve));
  stop();
  assert.ok(stopped);
  assert.deepEqual(results,[['ready',[{model:'latest'}]]]);
});

test('a rejected usage query reports unavailable without changing periods', async () => {
  const data = { async subscribe() { throw Error('invalidPeriod'); } };
  const result = await new Promise(resolve => {
    watchUsage(data, {period:'last7',getDeviceFilter:async () => ({})},resolve);
  });
  assert.equal(result,'unavailable');
});
