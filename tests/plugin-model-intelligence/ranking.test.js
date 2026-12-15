// @ts-check
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { rank } = require('../../plugins/model-intelligence/ranking.mjs');
const { models } = require('../../plugins/model-intelligence/snapshot.mjs');

test('frontier uses the cheapest score tie and excludes more expensive dominated models', () => {
  const data = [[3,4,10],[2,4,10],[2,2,8],[2,3,7],[1,4,0],[1,2,null]]
    .map(([input,output,score], index) => ({id:String(index),input,output,score}));
  /** @type {{id:string, position:number, efficient:boolean}[]} */
  const rows = rank(data,'score',75,Infinity);
  assert.deepEqual(rows.map(r => [r.id,r.position,r.efficient]), [
    ['1',1,true],['0',1,false],['2',3,true],['3',4,false],['4',5,true]
  ]);
  assert.equal(rank(data,'score',75,2.5)[0].price,2.5);
  assert.equal(rank(data,'score',0,2)[0].id,'2');
  assert.equal(rank(data,'score',100,1)[0].score,0);
  assert.deepEqual(rank(data,'score',100,0),[]);
});

test('bundled models have distinct identities, positive prices and a feasible default budget', () => {
  assert.equal(new Set(models.map(row=>row.id)).size,models.length);
  for (const row of models) assert.ok(row.input > 0 && row.output > 0 && row.name);
  for (const metric of ['intelligence','engineering','ui']) {
    for (const share of [0,75,100]) assert.ok(rank(models,metric,share,.1).length);
  }
});

test('metric columns rank ties together and leave missing scores last in both directions', () => {
  const { metricPlaces, sortRankings } = require('../../plugins/model-intelligence/ranking.mjs');
  const rows = [undefined,80,0,40,80,null].map(ui => ({ui}));
  assert.deepEqual([...metricPlaces(rows,'ui')],[[80,1],[40,3],[0,4]]);
  /** @param {typeof rows[number]} row */
  const score = row => row.ui;
  assert.deepEqual(sortRankings(rows,'ui',1).map(score),[0,40,80,80,undefined,null]);
  assert.deepEqual(sortRankings(rows,'ui',-1).map(score),[80,80,40,0,undefined,null]);
});

test('cost uses classified components and falls back only for missing rates and unknown tokens', () => {
  const { projectedCost } = require('../../plugins/model-intelligence/ranking.mjs');
  const { usageProfile } = require('../../plugins/model-intelligence/usage.mjs');
  const profile = usageProfile([{id:'a/b',name:'B'}],[
    {model:'b',totalTokens:1000,outputTokens:100,cacheReadTokens:500,cacheWriteTokens:50,unclassifiedTokens:50},
    {model:'b',totalTokens:200},{model:'other',totalTokens:900}]);
  assert.equal(profile.input,300);
  assert.equal(profile.unknown,250);
  assert.equal(projectedCost(profile,{price:3,input:2,output:6,cacheRead:0,cacheWrite:4}),.00215);
  assert.equal(projectedCost(profile,{price:3,input:2,output:6}),.00305);
});

test('alternatives keep only cheaper non-dominated choices inside the score band', () => {
  const { alternatives } = require('../../plugins/model-intelligence/ranking.mjs');
  const rows = [[64,16],[66,20],[63,8],[62,9],[61,4],[60,1]].map(([score,price])=>({score,price}));
  /** @param {typeof rows[number]} row */
  const cost = row => row.price;
  assert.deepEqual(alternatives(rows,rows[0],3,cost),[rows[2],rows[4]]);
  assert.deepEqual(alternatives(rows,rows[4],0,cost),[]);
});

test('missing output retains valid cache components and estimates only the remainder', () => {
  const { projectedCost } = require('../../plugins/model-intelligence/ranking.mjs');
  const { usageProfile } = require('../../plugins/model-intelligence/usage.mjs');
  const profile = usageProfile([{id:'a/b',name:'B'}],[
    {model:'b',totalTokens:1000,outputTokens:null,cacheReadTokens:1000},
    {model:'b',totalTokens:300,cacheWriteTokens:100,unclassifiedTokens:50}]);
  assert.equal(profile.read,1000);
  assert.equal(profile.write,100);
  assert.equal(profile.unknown,200);
  assert.equal(projectedCost(profile,{price:3,input:2,output:6,cacheRead:0.3,cacheWrite:4}),.0013);
});
