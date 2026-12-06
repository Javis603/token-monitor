'use strict';

const { parentPort, workerData } = require('node:worker_threads');

const { findAntigravityCliDetails, resolveSessionDetailForPlatform } = require('./sessionDetailResolver');

(async () => {
  try {
    let detail;
    if (workerData.action === 'listReasonixSessions') {
      detail = require('./providers/reasonix/sessions').readReasonixNativeSessions({ allTimeSince: workerData.allTimeSince });
    } else if (workerData.action === 'findAntigravityCliDetails') {
      detail = await findAntigravityCliDetails(workerData.sessionIds);
    } else {
      detail = await resolveSessionDetailForPlatform(workerData);
    }
    parentPort.postMessage({ ok: true, detail });
  } catch (error) {
    parentPort.postMessage({
      ok: false,
      error: {
        name: error?.name,
        message: error?.message,
        stack: error?.stack
      }
    });
  }
})();
