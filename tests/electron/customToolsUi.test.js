'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const customToolsUi = require('../../src/electron/renderer/customTools');

const SAMPLE_ID = 'custom-0123456789abcdef0123456789abcdef';
const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0ioAAAAASUVORK5CYII=';

test('buildToolPayload validates required fields and builds normalized payloads', () => {
  const clidex = customToolsUi.buildToolPayload({ name: 'Clidex', source: 'clidex' }, SAMPLE_ID, 'zh-CN');
  assert.equal(clidex.error, undefined);
  assert.equal(clidex.tool.id, SAMPLE_ID);
  assert.equal(clidex.tool.source, 'clidex');
  assert.equal(clidex.tool.location, '');

  const missingName = customToolsUi.buildToolPayload({ name: '   ', source: 'clidex' }, '', 'en');
  assert.match(missingName.error, /tool name/i);

  const badUrl = customToolsUi.buildToolPayload({
    name: 'Bad API', source: 'api', location: 'http://remote.example.com/usage', fields: { time: 't', total: 'n' }
  }, '', 'en');
  assert.match(badUrl.error, /https/i);

  const badTable = customToolsUi.buildToolPayload({
    name: 'Bad DB', source: 'sqlite', location: 'C:\\logs\\app.db', table: '123bad', fields: { time: 't', total: 'n' }
  }, '', 'en');
  assert.match(badTable.error, /table/i);

  const goodFile = customToolsUi.buildToolPayload({
    name: 'My CLI',
    source: 'file',
    location: 'C:\\logs\\usage.jsonl',
    icon: TINY_PNG,
    fields: { time: 'timestamp', input: 'usage.input', output: 'usage.output', cost: 'cost_usd' }
  }, '', 'en');
  assert.equal(goodFile.error, undefined);
  assert.match(goodFile.tool.id, /^custom-[a-f0-9]{32}$/);
  assert.equal(goodFile.tool.fields.input, 'usage.input');
});

test('exportTemplate omits local file paths and credentials and round-trips through parseTemplate', () => {
  const exported = customToolsUi.exportTemplate({
    id: SAMPLE_ID,
    name: 'Local JSONL',
    source: 'file',
    location: 'C:\\Users\\secret\\private.jsonl',
    icon: TINY_PNG,
    token: 'should-never-export',
    fields: { time: 'ts', total: 'tokens', cost: 'cost' }
  });

  assert.equal(exported.schema, 'token-monitor.custom-tool');
  assert.equal(exported.location, undefined);
  assert.equal(exported.token, undefined);
  assert.equal(exported.id, undefined);
  assert.equal(exported.fields.time, 'ts');

  const parsed = customToolsUi.parseTemplate(JSON.stringify(exported));
  assert.equal(parsed.name, 'Local JSONL');
  assert.equal(parsed.source, 'file');
  assert.equal(parsed.location, '');
  assert.equal(parsed.icon, TINY_PNG);
  assert.equal(parsed.fields.total, 'tokens');

  // Markdown fenced JSON returned by an AI assistant parses cleanly too.
  const fenced = customToolsUi.parseTemplate(`Here is your config:\n\`\`\`json\n${JSON.stringify(exported)}\n\`\`\``);
  assert.equal(fenced.name, 'Local JSONL');
  assert.equal(fenced.fields.time, 'ts');
  assert.match(customToolsUi.aiPromptText('zh-CN'), /token-monitor\.custom-tool/);

  assert.equal(customToolsUi.parseTemplate('{not-json'), null);
  assert.equal(customToolsUi.parseTemplate(JSON.stringify({ source: 'unknown' })), null);
});

test('syncRegistry updates custom labels and icon set without disturbing built-in clients', () => {
  const labels = { codex: 'Codex', [SAMPLE_ID]: 'Old Name' };
  const icons = new Set(['codex', SAMPLE_ID]);

  customToolsUi.syncRegistry([
    { id: SAMPLE_ID, name: 'Clidex', icon: TINY_PNG }
  ], labels, icons, null);
  assert.equal(labels.codex, 'Codex');
  assert.equal(labels[SAMPLE_ID], 'Clidex');
  assert.equal(icons.has('codex'), true);
  assert.equal(icons.has(SAMPLE_ID), true);

  // Removing the custom tool cleans up its label and icon registration.
  customToolsUi.syncRegistry([], labels, icons, null);
  assert.equal(labels.codex, 'Codex');
  assert.equal(Object.hasOwn(labels, SAMPLE_ID), false);
  assert.equal(icons.has('codex'), true);
  assert.equal(icons.has(SAMPLE_ID), false);

  // Clidex defaults to its built-in PNG icon and brand color even when no custom icon was uploaded.
  const colors = { codex: '#10a37f' };
  assert.match(customToolsUi.PRESETS.clidex.icon, /^data:image\/png;base64,/);
  customToolsUi.syncRegistry([{ id: SAMPLE_ID, name: 'Clidex', source: 'clidex', icon: '' }], labels, icons, null, colors);
  assert.equal(icons.has(SAMPLE_ID), true);
  assert.equal(customToolsUi.labelFor(SAMPLE_ID), 'Clidex');
  assert.equal(customToolsUi.hasIcon(SAMPLE_ID), true);
  assert.equal(colors[SAMPLE_ID], '#BDD62C');
  assert.equal(colors.codex, '#10a37f');
});
