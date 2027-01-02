'use strict';
const { normalizeLocalized } = require('./localized');
const isPortableCredentialId = id => typeof id === 'string' && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(id);
const FIELD_ID = /^[a-z][a-zA-Z0-9-]{0,39}$/;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function normalizeCredentials(raw) {
  if (raw === undefined) return null;
  if (!object(raw) || Object.keys(raw).some(key => !['fields', 'validation'].includes(key)) || !Array.isArray(raw.fields)
    || raw.validation !== undefined && typeof raw.validation !== 'boolean'
    || !raw.fields.length || raw.fields.length > 16) throw Error('invalid credential declaration');
  const ids = new Set();
  const fields = raw.fields.map(field => {
    const label = normalizeLocalized(field?.label, 80);
    const placeholder = field?.placeholder === undefined ? null : normalizeLocalized(field.placeholder, 120);
    if (!object(field) || typeof field.id !== 'string' || !FIELD_ID.test(field.id) || ids.has(field.id) || !label
      || Object.keys(field).some(key => !['id', 'label', 'control', 'required', 'placeholder', 'steps'].includes(key))
      || field.required !== undefined && typeof field.required !== 'boolean'
      || field.control !== undefined && !['input', 'textarea'].includes(field.control)
      || field.placeholder !== undefined && !placeholder) throw Error('invalid credential field');
    let steps = null;
    if (field.steps !== undefined) {
      if (!Array.isArray(field.steps) || !field.steps.length || field.steps.length > 8) throw Error('invalid credential field');
      steps = Object.freeze(field.steps.map(step => {
        const text = normalizeLocalized(step, 240);
        if (!text) throw Error('invalid credential field');
        return text;
      }));
    }
    ids.add(field.id);
    return Object.freeze({ id: field.id, label, control: field.control || 'input', required: field.required === true,
      ...(placeholder ? { placeholder } : {}), ...(steps ? { steps } : {}) });
  });
  return Object.freeze({ validation: raw.validation === true, fields: Object.freeze(fields) });
}
module.exports = { normalizeCredentials, isPortableCredentialId };
