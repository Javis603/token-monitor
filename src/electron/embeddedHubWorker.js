'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { createHub } = require('../hub/server');
const { syncPayload } = require('../shared/syncPayload');
const { projectPageUpload, projectUploadPages } = require('../shared/projectPageClient');
const { fixedRangeUploadPages } = require('../shared/fixedRangeClient');

const hub = createHub(workerData);
let fixedRangeAt;

function publishRanges(record, options) {
  try {
    for (const page of fixedRangeUploadPages(record, options)) {
      const accepted = hub.acceptFixedRange(record.deviceId, page);
      if (accepted.status !== 200) return false;
      if (accepted.complete) return true;
    }
  } catch (error) {
    if (!record.dailySessionPeriods || !(error instanceof RangeError)) throw error;
  }
  return false;
}

function ingest({ summary, options, stale }) {
  if (stale && stale !== summary.deviceId) hub.deleteDevice(stale);
  let projects;
  const getAllTimeProjectsRevision = () => (projects ??= projectPageUpload(summary))?.revision;
  const payload = syncPayload(summary, { ...options, getAllTimeProjectsRevision });
  const accepted = hub.ingest(payload);
  if (projects && payload.allTimeProjectsRevision && !hub.getProjectPages(payload.deviceId)) {
    try {
      for (const page of projectUploadPages(projects)) {
        const result = hub.acceptProjectPage(payload.deviceId, page);
        if (result.status !== 200) throw new Error('Hub returned ' + result.status);
        if (result.complete) break;
      }
    } catch (error) {
      console.error('[host-ingest] all-time project upload deferred:', error.message);
    }
  }
  const observation = JSON.stringify([summary.deviceId, summary.updatedAt, options.sessionTitleSyncGeneration,
    summary.projectsEnabled !== false, summary.nativeRangeWindows, Boolean(summary.dailySessionPeriods)]);
  if (summary.nativeRanges && fixedRangeAt !== observation) {
    try {
      if (publishRanges(summary, options)) fixedRangeAt = observation;
      else if (summary.dailySessionPeriods) publishRanges({ ...summary, dailySessionPeriods: undefined }, options);
    } catch (error) {
      console.error('[host-ingest] fixed range upload deferred:', error.message);
    }
  }
  if (summary.dailySessionPeriods && fixedRangeAt === observation
    && payload.history?.dailyTotalsOmitted > 0 && accepted.history?.summary?.activeDaysComplete !== true) {
    hub.restoreHistory(syncPayload(summary, { ...options, pagedSessions: true }));
  }
}

hub.onStats((stats, reason) => parentPort.postMessage({ stats, reason }));
parentPort.on('message', async ({ id, method, args }) => {
  try {
    let result;
    if (method === 'start') {
      await hub.start();
      result = hub.server.address().port;
    } else if (method === 'ingest') {
      ingest(args[0]);
    } else {
      result = await hub[method](...args);
    }
    parentPort.postMessage({ id, result });
  } catch (error) {
    parentPort.postMessage({ id, error: { message: error.message, code: error.code, current: error.current } });
  }
});
