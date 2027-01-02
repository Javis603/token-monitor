'use strict';
const { normalizeLocalized } = require('./localized');
const isPortableCredentialId = id => typeof id === 'string' && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(id);
const FIELD_ID = /^[a-z][a-zA-Z0-9-]{0,39}$/;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// Optional display hints (placeholder and 1–8 setup steps) for one credential
// field. They are guidance only and never become credential values.
function normalizeCredentialFieldHints(raw) {
  if (!object(raw) || Object.keys(raw).some(key => !['placeholder', 'steps'].includes(key))
    || (!Object.hasOwn(raw, 'placeholder') && !Object.hasOwn(raw, 'steps'))) throw Error('invalid credential field');
  const placeholder = raw.placeholder === undefined ? null : normalizeLocalized(raw.placeholder, 120);
  if (raw.placeholder !== undefined && !placeholder) throw Error('invalid credential field');
  let steps = null;
  if (raw.steps !== undefined) {
    if (!Array.isArray(raw.steps) || !raw.steps.length || raw.steps.length > 8) throw Error('invalid credential field');
    steps = Object.freeze(raw.steps.map(step => {
      const text = normalizeLocalized(step, 240);
      if (!text) throw Error('invalid credential field');
      return text;
    }));
  }
  return Object.freeze({ ...(placeholder ? { placeholder } : {}), ...(steps ? { steps } : {}) });
}

// hints is an optional Map of fieldId -> normalized display hints. The
// manifest-level credentialHints map supplies it; keeping hints outside the
// credential field object lets older hosts ignore them instead of rejecting
// the whole manifest.
function normalizeCredentials(raw, hints = null) {
  if (raw === undefined) {
    if (hints instanceof Map && hints.size) throw Error('invalid credential field');
    return null;
  }
  if (!object(raw) || Object.keys(raw).some(key => !['fields', 'validation'].includes(key)) || !Array.isArray(raw.fields)
    || raw.validation !== undefined && typeof raw.validation !== 'boolean'
    || !raw.fields.length || raw.fields.length > 16) throw Error('invalid credential declaration');
  const ids = new Set();
  const fields = raw.fields.map(field => {
    const label = normalizeLocalized(field?.label, 80);
    if (!object(field) || typeof field.id !== 'string' || !FIELD_ID.test(field.id) || ids.has(field.id) || !label
      || Object.keys(field).some(key => !['id', 'label', 'control', 'required'].includes(key))
      || field.required !== undefined && typeof field.required !== 'boolean'
      || field.control !== undefined && !['input', 'textarea'].includes(field.control)) throw Error('invalid credential field');
    const meta = hints instanceof Map && hints.has(field.id) ? hints.get(field.id) : null;
    ids.add(field.id);
    return Object.freeze({ id: field.id, label, control: field.control || 'input', required: field.required === true, ...(meta || {}) });
  });
  if (hints instanceof Map && [...hints.keys()].some(id => !ids.has(id))) throw Error('invalid credential field');
  return Object.freeze({ validation: raw.validation === true, fields: Object.freeze(fields) });
}
module.exports = { normalizeCredentials, normalizeCredentialFieldHints, isPortableCredentialId };
