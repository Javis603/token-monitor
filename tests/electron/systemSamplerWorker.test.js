// @ts-check
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { samplerClient } = require('../../src/electron/systemMonitor/samplerClient.mts');

test('the sampler worker reads, ranks and groups processes off the calling thread', async () => {
  const client = samplerClient();
  try {
    const first = await client.sample();
    assert.ok(first.total > 0);
    await client.rank();
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(typeof (await client.rank()).cpu, 'object');
    const table = await client.table();
    assert.ok(table.rows.length > 0);
    assert.ok(table.rows.every(row => Number.isInteger(row.group) && typeof row.app === 'string'));
  } finally {
    client.close();
  }
  // A closed client starts a new worker for the next call rather than hanging,
  // and that worker has no process table until it ranks.
  try {
    assert.ok((await client.sample()).total > 0);
    await assert.rejects(client.table(), /no ranking/);
  } finally { client.close(); }
});

test('the sampler worker exits once nothing has read for the idle period', async () => {
  let idled = 0;
  const client = samplerClient({ idleMs: 150, onIdle: () => idled++ });
  try {
    assert.ok((await client.sample()).total > 0);
    await new Promise(resolve => setTimeout(resolve, 100));
    await client.sample();
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(idled, 0, 'each read restarts the idle period');
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(idled, 1);
    // The next read starts a fresh worker, which has no ranking yet.
    assert.ok((await client.sample()).total > 0);
    await assert.rejects(client.table(), /no ranking/);
  } finally { client.close(); }
});
