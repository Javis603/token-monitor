// @ts-check
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBusinessDataService } = require('../../src/electron/plugins/businessData');
const auth = { active: true, pluginId: 'probe' };

test('fixed accounting reads the current native scan for all three resources without History', async t => {
  // The fixture holds calendar time still, so the query budget cannot refill.
  // Keep projection and filter costs independent of machine load as well.
  t.mock.method(performance, 'now', () => 0);
  const ranges = require('../../src/electron/renderer/fixedPeriodRanges');
  let now = new Date(2026, 11, 9, 12).getTime();
  let calls = 0;
  const service = createBusinessDataService({ now: () => now, loadHistory() { calls++; } });
  t.after(() => service.dispose());
  /** @typedef {import('../../src/electron/plugins/fixedAccounting').Stats} Stats */
  /** @type {Required<Pick<Stats, 'periods'|'nativeRangeWindows'|'devices'|'updatedAt'|'stale'>>} */
  const stats = { updatedAt:new Date(now).toISOString(), stale:false,
    devices: [{deviceId:'mac', updatedAt:new Date(now-1000).toISOString(), stale:true}], periods:{}, nativeRangeWindows:{} };
  const names = ['yesterday','week','last7','last30'];
  for (const [i, period] of names.entries()) {
    const window = ranges.rangeForSelection(period, { now, locale:'en-GB' });
    assert.ok(window);
    stats.nativeRangeWindows[period] = window;
    stats.periods[period] = { totalTokens:i+1, models:{gpt:i+1}, clients:{codex:i+1} };
  }
  service.publish(stats, { calendarLocale:'en-GB' });
  const filter = service.deviceFilter('mac',auth);
  for (const [i,period] of names.entries()) {
    for (const resource of ['models','usage','tools']) {
      const result = await service.query({version:1,resource,period},auth);
      assert.equal(result.availability,'available');
      assert.equal(result.rows.length,1);
      assert.equal(result.rows[0].period,period);
      assert.equal(result.rows[0].totalTokens,i+1);
      assert.equal(result.rows[0].collectedAt,stats.updatedAt);
      assert.equal(result.rows[0].stale,false);
    }
    const scoped = await service.query({version:1,resource:'models',period,filter},auth);
    assert.equal(scoped.rows[0].deviceId,filter.deviceId);
    assert.equal(scoped.rows[0].collectedAt,stats.devices[0].updatedAt);
    assert.equal(scoped.rows[0].stale,true);
    assert.equal(scoped.rows[0].totalTokens,i+1);
  }
  const fixed = {version:1,resource:'models',period:'week'};
  assert.equal((await service.query({...fixed,filter:{deviceId:'unknown'}},auth)).availability,'scopeUnavailable');
  for (const resource of ['history','sessions','projects','liveRate']) {
    assert.equal((await service.query({...fixed,resource},auth)).availability,'invalidPeriod');
  }
  // Reuse the scan and its windows so only aggregate freshness changes.
  const updatedAt = new Date(now + 1000).toISOString();
  service.publish({ ...stats, updatedAt }, { calendarLocale:'en-GB' });
  assert.equal((await service.query(fixed,auth)).rows[0].collectedAt,updatedAt);
  service.publish({ ...stats, updatedAt, stale:true }, { calendarLocale:'en-GB' });
  assert.equal((await service.query(fixed,auth)).rows[0].stale,true);
  now += 86400000;
  assert.equal((await service.query(fixed,auth)).availability,'notCollected');
  assert.equal(calls,0);
});

test('fixed model reads bind device and revision, and discard in-flight results from another source', async t => {
  /** @type {(value: {period: {models: Record<string,number>}}) => void} */
  let finish = () => assert.fail('missing range request');
  /** @type {Array<[string,string|null]>} */
  const calls = [];
  const service = createBusinessDataService({loadSyncedRange: async (stats, period, id) => {
    calls.push([period,id]);
    if (period === 'week') return new Promise(resolve => { finish = resolve; });
    assert.ok(id && stats.fixedRangeRevisions);
    return {period:{models:{gpt:Number(stats.fixedRangeRevisions[id])}}};
  }});
  t.after(() => service.dispose());
  /** @param {number} revision @param {string} sourceId */
  const publish = (revision, sourceId) => service.publish({
    devices:[{deviceId:'mac'},{deviceId:'pc'}],fixedRangeRevisions:{mac:revision,pc:10}
  },{sourceId});
  publish(1,'hub');
  const filter = service.deviceFilter('mac',auth);
  const request = {version:1,resource:'models',period:'last7',filter};
  assert.equal((await service.query(request,auth)).rows[0].totalTokens,1);
  publish(2,'hub');
  assert.equal((await service.query(request,auth)).rows[0].totalTokens,2);
  const pending = service.query({...request,period:'week'},auth);
  await new Promise(resolve => setImmediate(resolve));
  publish(3,'other');
  finish({period:{models:{private:12}}});
  assert.deepEqual((await pending).rows,[]);
  assert.deepEqual(calls,[['last7','mac'],['last7','mac'],['week','mac']]);
});
