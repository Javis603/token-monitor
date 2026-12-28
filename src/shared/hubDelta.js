'use strict';

const own = (object, key) => Object.hasOwn(object, key);
const object = value => value !== null && typeof value === 'object';
const escape = key => (key.includes('~') || key.includes('/') ? key.replace(/~/g, '~0').replace(/\//g, '~1') : key);
const omittedJsonProperty = value => value === undefined || typeof value === 'function' || typeof value === 'symbol';
const hasToJson = value => object(value) && typeof value.toJSON === 'function';

// Structural JSON equality matching JSON.stringify wire semantics without
// allocating intermediate JSON strings for unchanged session/project rows.
// Exotic values (Date, boxed primitives, custom toJSON, BigInt) fall back to
// JSON.stringify so wire behavior stays exact.
function sameJsonValue(left, right) {
  if (left === right) return true;
  const leftObj = object(left);
  const rightObj = object(right);
  if (!leftObj || !rightObj) {
    if (typeof left === 'bigint' || typeof right === 'bigint') {
      return JSON.stringify(left) === JSON.stringify(right);
    }
    if (!leftObj && !rightObj) {
      if (omittedJsonProperty(left) && omittedJsonProperty(right)) return true;
      const leftNull = left === null || (typeof left === 'number' && !Number.isFinite(left));
      const rightNull = right === null || (typeof right === 'number' && !Number.isFinite(right));
      return leftNull && rightNull;
    }
    const obj = leftObj ? left : right;
    const proto = Object.getPrototypeOf(obj);
    if ((Array.isArray(obj) || proto === Object.prototype || proto === null) && obj.toJSON === undefined) return false;
    return JSON.stringify(left) === JSON.stringify(right);
  }
  const leftArray = Array.isArray(left);
  const rightArray = Array.isArray(right);
  if (leftArray !== rightArray) {
    if (left.toJSON === undefined && right.toJSON === undefined) {
      const lp = Object.getPrototypeOf(left);
      const rp = Object.getPrototypeOf(right);
      if ((leftArray || lp === Object.prototype || lp === null)
        && (rightArray || rp === Object.prototype || rp === null)) return false;
    }
    return JSON.stringify(left) === JSON.stringify(right);
  }
  if (leftArray) {
    if (left.toJSON !== undefined || right.toJSON !== undefined) {
      return JSON.stringify(left) === JSON.stringify(right);
    }
    const len = left.length;
    if (len !== right.length) return false;
    for (let i = 0; i < len; i += 1) {
      let lv = left[i];
      let rv = right[i];
      if (lv === rv) continue;
      if (hasToJson(lv) || hasToJson(rv)) return JSON.stringify(left) === JSON.stringify(right);
      if (omittedJsonProperty(lv)) lv = null;
      if (omittedJsonProperty(rv)) rv = null;
      if (!sameJsonValue(lv, rv)) return false;
    }
    return true;
  }
  const leftProto = Object.getPrototypeOf(left);
  const rightProto = Object.getPrototypeOf(right);
  if ((leftProto !== Object.prototype && leftProto !== null)
    || (rightProto !== Object.prototype && rightProto !== null)
    || left.toJSON !== undefined || right.toJSON !== undefined) {
    return JSON.stringify(left) === JSON.stringify(right);
  }
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  const leftLen = leftKeys.length;
  const rightLen = rightKeys.length;
  // Fast path: check key order and omitted/toJSON eligibility before recursing
  // so distinct objects with trailing omitted keys never compare children twice.
  if (leftLen === rightLen) {
    let ordered = true;
    for (let i = 0; i < leftLen; i += 1) {
      const key = leftKeys[i];
      if (rightKeys[i] !== key) { ordered = false; break; }
      const lv = left[key];
      const rv = right[key];
      if (omittedJsonProperty(lv) || omittedJsonProperty(rv)) { ordered = false; break; }
      if (hasToJson(lv) || hasToJson(rv)) return JSON.stringify(left) === JSON.stringify(right);
    }
    if (ordered) {
      for (let i = 0; i < leftLen; i += 1) {
        const key = leftKeys[i];
        if (!sameJsonValue(left[key], right[key])) return false;
      }
      return true;
    }
  }
  let leftCount = 0;
  for (let i = 0; i < leftLen; i += 1) {
    const key = leftKeys[i];
    const lv = left[key];
    if (omittedJsonProperty(lv)) continue;
    if (hasToJson(lv)) return JSON.stringify(left) === JSON.stringify(right);
    leftCount += 1;
    if (!own(right, key)) return false;
    const rv = right[key];
    if (hasToJson(rv)) return JSON.stringify(left) === JSON.stringify(right);
    if (omittedJsonProperty(rv) || !sameJsonValue(lv, rv)) return false;
  }
  let rightCount = 0;
  for (let i = 0; i < rightLen; i += 1) {
    const rv = right[rightKeys[i]];
    if (omittedJsonProperty(rv)) continue;
    if (hasToJson(rv)) return JSON.stringify(left) === JSON.stringify(right);
    rightCount += 1;
    if (rightCount > leftCount) return false;
  }
  return leftCount === rightCount;
}

// RFC 6902 add/remove/replace only. Arrays of unchanged length are compared by
// index; structural array edits replace the array, avoiding index-shift scripts.
// Compare the JSON representation: undefined object members are not on the wire.
function statsPatch(previous, next) {
  const patch = [];
  function visit(before, after, path) {
    if (before === after) return;
    if (object(before) && object(after) && Array.isArray(before) === Array.isArray(after)) {
      if (Array.isArray(after)) {
        if (before.length !== after.length) { patch.push({ op: 'replace', path, value: after }); return; }
        for (let i = 0; i < after.length; i++) visit(before[i] ?? null, after[i] ?? null, `${path}/${i}`);
      } else {
        const beforeKeys = Object.keys(before);
        for (let i = 0; i < beforeKeys.length; i += 1) {
          const key = beforeKeys[i];
          if (before[key] !== undefined && (!own(after, key) || after[key] === undefined)) {
            patch.push({ op: 'remove', path: `${path}/${escape(key)}` });
          }
        }
        // Sessions/projects are keyed records. Compare rows structurally
        // instead of walking every unchanged metadata field or stringifying.
        const rows = path.endsWith('/sessions') || path.endsWith('/projects');
        const afterKeys = Object.keys(after);
        for (let i = 0; i < afterKeys.length; i += 1) {
          const key = afterKeys[i];
          const afterValue = after[key];
          if (afterValue === undefined) continue;
          const hasBefore = own(before, key);
          const beforeValue = hasBefore ? before[key] : undefined;
          if (hasBefore && beforeValue === afterValue) continue;
          if (!hasBefore || beforeValue === undefined) {
            patch.push({ op: 'add', path: `${path}/${escape(key)}`, value: afterValue });
          } else if (rows) {
            if (!sameJsonValue(beforeValue, afterValue)) {
              patch.push({ op: 'replace', path: `${path}/${escape(key)}`, value: afterValue });
            }
          } else {
            visit(beforeValue, afterValue, `${path}/${escape(key)}`);
          }
        }
      }
    } else patch.push({ op: 'replace', path, value: after });
  }
  visit(previous, next, '');
  return patch;
}

// Copy each affected container once per event. Own-property traversal and data
// property writes let session keys such as "__proto__" stay data, not setters.
// Malformed patches fail atomically; the caller reconnects for a full snapshot.
function applyStatsPatch(stats, patch) {
  if (!Array.isArray(patch)) throw new Error('invalid_stats_patch');
  const copies = new WeakSet();
  function copy(value) {
    if (!object(value)) throw new Error('invalid_stats_patch_parent');
    if (copies.has(value)) return value;
    const result = Array.isArray(value) ? [...value] : { ...value };
    copies.add(result);
    return result;
  }
  const put = (target, key, value) => Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
  let result = stats;
  for (const entry of patch) {
    if (!entry || !['add', 'remove', 'replace'].includes(entry.op) || typeof entry.path !== 'string'
      || (entry.op !== 'remove' && !own(entry, 'value'))) throw new Error('invalid_stats_patch');
    if (entry.path === '') {
      if (entry.op === 'remove') throw new Error('invalid_stats_patch_root');
      // Never mutate a value owned by the event if a following operation edits it.
      result = entry.value;
      continue;
    }
    if (!entry.path.startsWith('/') || /~(?![01])/u.test(entry.path)) throw new Error('invalid_stats_pointer');
    const keys = entry.path.slice(1).split('/').map(key => key.replace(/~1/g, '/').replace(/~0/g, '~'));
    result = copy(result);
    let parent = result;
    for (const key of keys.slice(0, -1)) {
      if (!own(parent, key)) throw new Error('missing_stats_patch_parent');
      const child = copy(parent[key]);
      put(parent, key, child);
      parent = child;
    }
    const key = keys.at(-1);
    if (Array.isArray(parent)) {
      const index = key === '-' ? parent.length : /^(0|[1-9]\d*)$/.test(key) ? Number(key) : NaN;
      if (!Number.isSafeInteger(index) || index > parent.length || (entry.op !== 'add' && index === parent.length)) throw new Error('invalid_stats_patch_index');
      if (entry.op === 'add') parent.splice(index, 0, entry.value);
      else if (entry.op === 'remove') parent.splice(index, 1);
      else parent[index] = entry.value;
    } else {
      if (entry.op !== 'add' && !own(parent, key)) throw new Error('missing_stats_patch_target');
      if (entry.op === 'remove') delete parent[key];
      else put(parent, key, entry.value);
    }
  }
  return result;
}

// A private connection baseline must not be replaced by REST reads or local
// overlays. A dropped/reordered delta reconnects instead of publishing mixed data.
function createStatsStreamReceiver(applyFreshness) {
  let stats = null;
  let revision = null;
  return {
    receive(event, data) {
      if (event === 'snapshot' || event === 'stats') {
        if (!object(data?.stats) || Array.isArray(data.stats)) throw new Error('invalid_stats_snapshot');
        stats = data.stats;
        revision = Number.isSafeInteger(data.revision) ? data.revision : null;
      } else if (event === 'delta') {
        if (!stats || revision === null || data?.baseRevision !== revision || data.revision !== revision + 1) throw new Error('stats_revision_mismatch');
        const next = applyStatsPatch(stats, data.patch);
        if (!object(next) || Array.isArray(next)) throw new Error('invalid_stats_snapshot');
        stats = next;
        revision = data.revision;
      } else if (event === 'freshness') {
        if (!stats || !object(data?.stats) || Array.isArray(data.stats)) throw new Error('invalid_stats_freshness');
        const versioned = Number.isSafeInteger(data?.revision);
        if ((revision !== null && !versioned) || (versioned && (revision === null || data.baseRevision !== revision || data.revision !== revision + 1))) throw new Error('stats_revision_mismatch');
        stats = applyFreshness(stats, data);
        revision = versioned ? data.revision : null;
      } else return null;
      return stats;
    }
  };
}

module.exports = { sameJsonValue, statsPatch, applyStatsPatch, createStatsStreamReceiver };
