// @ts-check
'use strict';

const { applyStatsPatch } = require('./hubDelta');
const {
  FIXED_RANGE_PAGE_BYTES,
  admitFixedRangeIndex,
  admitFixedRangePage,
  admitFixedRangeRow,
  decodeFixedRangePeriod,
  MAX_DAILY_RANGE_PAGES,
  rangesMatchDeviceDay,
  fixedRangeRowKey,
  compareFixedRangeRows,
  sameFixedRangeValue
} = require('./fixedRangeSync');
const encoder = new TextEncoder();

/** @typedef {Record<string, any>} JsonRecord */
const MAX_STAGED_UPLOADS = 4;
const STAGE_IDLE_MS = 5 * 60_000;
const MAX_REPLACEMENTS_PER_OBSERVATION = 32;

// Deleting titled pages must retire their revision as well. Keep only the
// compact replay guard, tied to the usage observation that created it.
/** @param {JsonRecord} snapshot */
function retireFixedRangeSnapshot(snapshot) {
  return {
    observedAt: snapshot.observedAt,
    revision: null,
    pageCount: 0,
    pages: [],
    retiredRevisions: [...(snapshot.retiredRevisions || []), snapshot.revision]
  };
}

// Older ingest callers can overwrite the ordinary record. Carry the newest
// accepted usage clock through that overwrite so its range cannot reappear.
/** @param {JsonRecord} record @param {JsonRecord | undefined} previous */
function rememberFixedRangeObservation(record, previous) {
  const latest = previous?.fixedRangeObservedAt ?? previous?.updatedAt;
  const latestTime = Date.parse(latest);
  const incomingTime = Date.parse(record.updatedAt);
  if (Number.isFinite(latestTime) && (!Number.isFinite(incomingTime) || latestTime > incomingTime)) {
    record.fixedRangeObservedAt = latest;
  }
}

/** @param {JsonRecord | undefined} device */
function hasCurrentFixedRangeObservation(device) {
  return Boolean(device && !device.fixedRangeObservedAt);
}

/** @param {JsonRecord} device */
function withoutFixedRangeObservation(device) {
  if (!device.fixedRangeObservedAt) return device;
  const { fixedRangeObservedAt: _observedAt, ...visible } = device;
  return visible;
}

/**
 * @param {any} left
 * @param {any} right
 * @returns {boolean}
 */
function sameJson(left, right) {
  return sameFixedRangeValue(left, right);
}

/**
 * @param {import('./fixedRangeSync').DetailRow[]} baseRows
 * @param {boolean} projectsEnabled
 */
function canReuseAdmittedBaseRows(baseRows, projectsEnabled) {
  if (!baseRows.length) return false;
  if (projectsEnabled) return true;
  for (let i = 0; i < baseRows.length; i += 1) {
    const row = baseRows[i];
    if (row[1] === 'projects' || Boolean(row[3]?.projectId) || Boolean(row[3]?.projectLabel)) return false;
  }
  return true;
}

/**
 * Apply a page delta against previously admitted base rows, validating wire
 * page size and normalizing only the newly upserted rows.
 * @param {JsonRecord} delta
 * @param {import('./fixedRangeSync').DetailRow[]} baseRows
 * @param {{ preserveSessionTitles: boolean, projectsEnabled: boolean }} options
 */
function admitFixedRangePageDelta(delta, baseRows, { preserveSessionTitles, projectsEnabled }) {
  if (!Array.isArray(delta.upsert) || !Array.isArray(delta.remove)) return null;
  if (!delta.upsert.length && !delta.remove.length) {
    return encoder.encode(JSON.stringify(baseRows)).byteLength <= FIXED_RANGE_PAGE_BYTES ? baseRows : null;
  }
  const rows = new Map(baseRows.map(row => [fixedRangeRowKey(row), row]));
  for (const key of delta.remove) {
    if (typeof key !== 'string' || !rows.delete(key)) return null;
  }
  const added = new Set();
  /** @type {[string, import('./fixedRangeSync').DetailRow][]} */
  const upserts = [];
  for (const row of delta.upsert) {
    if (!Array.isArray(row) || row.length !== 4 || row.slice(0, 3).some(field => typeof field !== 'string')) return null;
    const detail = /** @type {import('./fixedRangeSync').DetailRow} */ (row);
    const key = fixedRangeRowKey(detail);
    if (added.has(key)) return null;
    added.add(key);
    rows.set(key, detail);
    upserts.push([key, detail]);
  }
  const combined = [...rows.values()].sort(compareFixedRangeRows);
  if (!combined.length) return [];
  if (encoder.encode(JSON.stringify(combined)).byteLength > FIXED_RANGE_PAGE_BYTES) return null;
  if (upserts.length) {
    for (const [key, rawRow] of upserts) {
      const admitted = admitFixedRangeRow(rawRow, { preserveSessionTitles, projectsEnabled });
      if (!admitted) return null;
      rows.set(key, admitted);
    }
    return [...rows.values()].sort(compareFixedRangeRows);
  }
  return combined;
}

/**
 * @param {JsonRecord} delta
 * @param {import('./fixedRangeSync').DetailRow[]} baseRows
 */
function applyFixedRangePageDelta(delta, baseRows) {
  if (!Array.isArray(delta.upsert) || !Array.isArray(delta.remove)) return null;
  const rows = new Map(baseRows.map(row => [fixedRangeRowKey(row), row]));
  for (const key of delta.remove) {
    if (typeof key !== 'string' || !rows.delete(key)) return null;
  }
  const added = new Set();
  for (const row of delta.upsert) {
    if (!Array.isArray(row) || row.length !== 4 || row.slice(0, 3).some(field => typeof field !== 'string')) return null;
    const detail = /** @type {import('./fixedRangeSync').DetailRow} */ (row);
    const key = fixedRangeRowKey(detail);
    if (added.has(key)) return null;
    added.add(key);
    rows.set(key, detail);
  }
  return [...rows.values()].sort(compareFixedRangeRows);
}

/**
 * A batch contains consecutive pages for one publication and consent generation.
 * @param {JsonRecord} payload
 * @returns {JsonRecord[] | null}
 */
function fixedRangeRequestPages(payload) {
  if (payload?.pages === undefined) return [payload];
  if (payload.firstPage !== undefined) {
    const { firstPage, revision, observedAt, sessionTitleSyncGeneration, baseRevision, pages } = payload;
    if (!Array.isArray(pages) || !pages.length || !Number.isSafeInteger(firstPage) || firstPage < 0
      || firstPage + pages.length > MAX_DAILY_RANGE_PAGES) return null;
    const expanded = pages.map((entry, offset) => {
      if (Number.isSafeInteger(entry) && entry >= 0 && typeof baseRevision === 'string') {
        entry = { delta: { baseRevision, basePage: entry, upsert: [], remove: [] } };
      }
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
      return { ...entry, page: firstPage + offset, revision, observedAt, sessionTitleSyncGeneration };
    });
    return expanded.every(Boolean) ? expanded : null;
  }
  if (!Array.isArray(payload.pages) || payload.pages.length < 2 || payload.pages.length > MAX_DAILY_RANGE_PAGES) return null;
  const [first] = payload.pages;
  if (!Number.isSafeInteger(first?.page) || first.page < 0 || first.page + payload.pages.length > MAX_DAILY_RANGE_PAGES) return null;
  return payload.pages.every((page, offset) => page?.page === first.page + offset
    && page.revision === first.revision && page.observedAt === first.observedAt
    && page.sessionTitleSyncGeneration === first.sessionTitleSyncGeneration) ? payload.pages : null;
}

/**
 * Keep the currently published upload visible while receiving its replacement.
 * Each stage belongs to one device and one usage revision.
 */
function createFixedRangeUploads() {
  /** @type {Map<string, JsonRecord>} */
  const stages = new Map();

  /**
   * @param {string} deviceId
   * @param {JsonRecord} payload
   * @param {JsonRecord | undefined} device
   * @param {boolean} preserveSessionTitles
   * @param {JsonRecord} [published] metadata and rows for a replayed page
   */
  function accept(deviceId, payload, device, preserveSessionTitles = false, published) {
    if (typeof payload?.revision !== 'string' || !/^[a-f0-9-]{16,64}$/.test(payload.revision)
      || !Number.isInteger(payload.page) || payload.page < 0) return { status: 400 };
    if (!device || !hasCurrentFixedRangeObservation(device) || !device.periodWindows?.today || device.updatedAt !== payload.observedAt) {
      return { status: 409 };
    }
    const { observedAt, revision } = payload;
    const observationTime = Date.parse(observedAt);
    const publishedTime = Date.parse(published?.observedAt);
    if (!Number.isFinite(observationTime)) return { status: 400 };
    if (publishedTime > observationTime) return { status: 409 };
    const titleGeneration = preserveSessionTitles ? payload.sessionTitleSyncGeneration : null;
    const projectsEnabled = device.projectsEnabled !== false;
    let rangesInput = payload.ranges;
    if (payload.indexDelta !== undefined) {
      const indexDelta = payload.indexDelta;
      if (payload.page !== 0 || rangesInput !== undefined || !indexDelta
        || !Array.isArray(indexDelta.patch) || indexDelta.patch.length > 20000) return { status: 400 };
      if (!published?.revision || published.revision !== indexDelta.baseRevision
        || published.titleGeneration !== titleGeneration) return { status: 409 };
      try { rangesInput = applyStatsPatch(published.ranges, indexDelta.patch); }
      catch (_) { return { status: 400 }; }
    }
    let rowsInput = payload.rows;
    /** @type {import('./fixedRangeSync').DetailRow[] | undefined} */
    let admittedDeltaPage;
    let baseHash;
    if (payload.delta !== undefined) {
      const delta = payload.delta;
      if (!delta || typeof delta !== 'object' || rowsInput !== undefined
        || typeof delta.baseRevision !== 'string' || !Number.isSafeInteger(delta.basePage) || delta.basePage < 0) {
        return { status: 400 };
      }
      if (!published?.revision || published.revision !== delta.baseRevision || published.titleGeneration !== titleGeneration) {
        return { status: 409 };
      }
      const baseRows = published.pages?.[delta.basePage] ?? published.baseRows;
      if (Array.isArray(baseRows)) {
        if (canReuseAdmittedBaseRows(baseRows, projectsEnabled)) {
          const admitted = admitFixedRangePageDelta(delta, baseRows, { preserveSessionTitles, projectsEnabled });
          if (!admitted) return { status: 400 };
          admittedDeltaPage = admitted;
        } else {
          rowsInput = applyFixedRangePageDelta(delta, baseRows);
          if (!rowsInput) return { status: 400 };
        }
      } else {
        if (published.revision === revision || !Number.isInteger(published.pageCount)
          || delta.basePage >= published.pageCount) return { status: 409 };
        baseHash = published.pageHashes?.[delta.basePage];
        if (!Array.isArray(delta.upsert) || !Array.isArray(delta.remove)) return { status: 400 };
        if (!baseHash || delta.upsert.length || delta.remove.length) return { status: 409, needsBaseRows: true };
      }
    }
    const admitPage = (/** @type {number} */ totalPages) => {
      if (admittedDeltaPage !== undefined) {
        return totalPages === 0
          ? (admittedDeltaPage.length === 0 ? [] : null)
          : (admittedDeltaPage.length > 0 ? admittedDeltaPage : null);
      }
      if (totalPages === 0) return Array.isArray(rowsInput) && rowsInput.length === 0 ? [] : null;
      return admitFixedRangePage(rowsInput, { projectsEnabled, preserveSessionTitles });
    };
    const indexMatches = (/** @type {JsonRecord} */ ranges, /** @type {number} */ totalPages) => (
      payload.page !== 0 || (payload.totalPages === totalPages
        && sameJson(admitFixedRangeIndex(rangesInput, payload.totalPages), ranges))
    );
    if (published?.revision === revision) {
      const page = admitPage(published.pageCount);
      if (published.observedAt !== observedAt || published.titleGeneration !== titleGeneration
        || !indexMatches(published.ranges, published.pageCount) || !page || !sameJson(page, published.rows)) return { status: 409 };
      return { status: 200, complete: true };
    }
    const retiredRevisions = published && publishedTime === observationTime
      ? [...(published.retiredRevisions || []), ...(published.revision ? [published.revision] : [])]
      : [];
    if (retiredRevisions.includes(revision) || retiredRevisions.length > MAX_REPLACEMENTS_PER_OBSERVATION) {
      return { status: 409 };
    }
    const now = Date.now();
    for (const [id, staged] of stages) {
      if (staged.expiresAt <= now) stages.delete(id);
    }
    let stage = stages.get(deviceId);
    if (payload.page === 0 && stage?.revision !== revision) {
      const ranges = admitFixedRangeIndex(rangesInput, payload.totalPages);
      if (!ranges || !rangesMatchDeviceDay(ranges, device.periodWindows.today.key)) return { status: 400 };
      if (!stage && stages.size >= MAX_STAGED_UPLOADS) return { status: 429 };
      stage = { observedAt, revision, ranges, totalPages: payload.totalPages, pages: [],
        titleGeneration, projectsEnabled };
    }
    if (!stage || stage.revision !== revision || stage.observedAt !== observedAt
      || payload.page > stage.pages.length
      || stage.titleGeneration !== titleGeneration || stage.projectsEnabled !== projectsEnabled) {
      return { status: 409 };
    }
    // Only a whole, previously admitted range proves row identity and uniqueness
    // without reading any rows. Mixed pages still need cross-page validation.
    let page;
    if (baseHash && published) {
      const name = Object.keys(stage.ranges).find(key => stage.ranges[key].firstPage === payload.page
        && stage.ranges[key].pageCount === 1);
      const before = name && published.ranges[name];
      const after = name && stage.ranges[name];
      if (!before || before.pageCount !== 1 || before.firstPage !== payload.delta.basePage
        || before.start !== after.start || before.end !== after.end
        || before.sessions !== after.sessions || before.projects !== after.projects
        || (!projectsEnabled && before.projects)) return { status: 409, needsBaseRows: true };
      page = { hash: baseHash };
    } else {
      page = admitPage(stage.totalPages);
    }
    if (payload.page < stage.pages.length) {
      if (!indexMatches(stage.ranges, stage.totalPages) || !page || !sameJson(page, stage.pages[payload.page])) {
        return { status: 409 };
      }
      return { status: 200, complete: false };
    }
    if (!page) return { status: 400 };
    const pages = stage.totalPages === 0 ? [] : [...stage.pages, page];
    if (pages.length !== stage.totalPages) {
      stages.set(deviceId, { ...stage, pages, expiresAt: now + STAGE_IDLE_MS });
      return { status: 200, complete: false };
    }
    for (const [name, entry] of Object.entries(stage.ranges)) {
      const rangePages = pages.slice(entry.firstPage, entry.firstPage + entry.pageCount);
      if (rangePages.length === 1 && rangePages[0].hash) continue;
      if (!decodeFixedRangePeriod(stage.ranges, rangePages, name)) return { status: 400 };
    }
    stages.delete(deviceId);
    return { status: 200, complete: true, snapshot: {
      observedAt, revision, ranges: stage.ranges, pages, titleGeneration: stage.titleGeneration, retiredRevisions
    } };
  }

  return { accept, discard: (/** @type {string} */ id) => stages.delete(id) };
}

module.exports = {
  createFixedRangeUploads, fixedRangeRequestPages, retireFixedRangeSnapshot, rememberFixedRangeObservation,
  hasCurrentFixedRangeObservation, withoutFixedRangeObservation
};
