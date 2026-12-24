'use strict';

(function exposeProjectKey(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TokenMonitorProjectKey = api;
})(typeof window !== 'undefined' ? window : null, function createProjectKeyApi() {
  function toNfcTrimmed(value) {
    const trimmed = String(value || '').trim();
    if (!trimmed) return '';
    // ASCII strings are already in Unicode NFC; skip ICU normalization on them.
    for (let i = 0; i < trimmed.length; i += 1) {
      if (trimmed.charCodeAt(i) > 0x7f) return trimmed.normalize('NFC');
    }
    return trimmed;
  }

  function canonicalProjectKey(value) {
    const label = toNfcTrimmed(value);
    if (!label) return '';
    const lowered = label.toLowerCase();
    for (let i = 0; i < lowered.length; i += 1) {
      if (lowered.charCodeAt(i) > 0x7f) return lowered.normalize('NFC');
    }
    return lowered;
  }

  function deterministicProjectLabel(left, right) {
    if (left === right) return toNfcTrimmed(left);
    const a = toNfcTrimmed(left);
    const b = toNfcTrimmed(right);
    if (!a) return b;
    if (!b) return a;
    return a < b ? a : b;
  }

  return { canonicalProjectKey, deterministicProjectLabel };
});
