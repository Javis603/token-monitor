// @ts-check
'use strict';

// One spelling per model: provider paths, dots, dates and version tags vary by tool.
// The App compares this key with the service's price list before a name leaves the
// computer, and the service prices usage by the same key.
/** @param {unknown} name */
function modelKey(name) {
  return String(name).toLowerCase()
    .replace(/^.*\//, '')
    .replace(/[@:].*$/, '')
    .replace(/^(?:[a-z]+\.)+(?=[a-z])/, '')
    .replace(/[._\s]+/g, '-')
    .replace(/-v\d+$/, '')
    .replace(/-(?:20\d{6}|20\d{2}-\d{2}-\d{2})$/, '')
    .replace(/^([a-z]+)-\1-/, '$1-')
    .replace(/^deepseek-(?=\d)/, 'deepseek-v');
}

const EFFORT_SUFFIX = /-(?:none|minimal|low|medium|high|xhigh|max|thinking|preview|latest|default)$/;
// Google's tools write internal builds as a letter: gemini-3.8-flash-n.
const GEMINI_BUILD = /^(gemini-.+)-[a-z]$/;

/**
 * The listed key a model name resolves to, ignoring effort and build suffixes, or ''.
 * @param {unknown} name
 * @param {(key: string) => boolean} isListed
 */
function resolveModelKey(name, isListed) {
  for (let key = modelKey(name); ;) {
    if (isListed(key)) return key;
    const shorter = key.replace(EFFORT_SUFFIX, '').replace(GEMINI_BUILD, '$1');
    if (shorter === key) return '';
    key = shorter;
  }
}

module.exports = { modelKey, resolveModelKey };
