// @ts-check
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const espree = require('espree');

const renderer = path.join(__dirname, '../../src/electron/renderer');
const app = fs.readFileSync(path.join(renderer, 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(renderer, 'index.html'), 'utf8');
const start = html.indexOf('<template id="settingsMarkup">');
const markup = html.slice(start, html.indexOf('</template>', start));
/** @param {string} source */
const parse = source => /** @type {any} */ (espree.parse(source, { ecmaVersion: 'latest', range: true }));
const program = parse(app);
/** @param {string} name */
const functionNode = name => program.body.find((/** @type {any} */ node) => node.type === 'FunctionDeclaration' && node.id.name === name);
/** @param {any} node */
const sourceOf = node => app.slice(...node.range);

const ids = new Set([...markup.matchAll(/ id="([^"]+)"/g)].map(match => match[1]));
const keys = new Set([...sourceOf(functionNode('bindSettingsElements')).matchAll(/^ {4}(\w+): /gm)].map(match => match[1]));

/**
 * Settings elements a script touches while it loads, at any nesting. Function
 * bodies run later, except one that is called where it is written.
 * @param {any} root
 */
function settingsTouchedOnLoad(root) {
  /** @type {string[]} */
  const found = [];
  /** @param {any} node */
  const visit = node => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(visit);
    if (/Function/.test(node.type)) return;
    if (node.type === 'MemberExpression' && node.object.name === 'els' && keys.has(node.property.name || node.property.value)) found.push(node.property.name || node.property.value);
    if (node.type === 'CallExpression') {
      if (node.callee.property?.name === 'getElementById' && ids.has(node.arguments[0]?.value)) found.push(node.arguments[0].value);
      if (/Function/.test(node.callee.type)) visit(node.callee.body);
    }
    for (const [key, child] of Object.entries(node)) if (key !== 'range') visit(child);
  };
  visit(root);
  return found;
}

// An optional call on a missing element would drop its listener silently.
test('nothing that runs while the page loads touches a Settings element', () => {
  assert.ok(start > 0 && ids.size > 200 && keys.size > 200);
  assert.deepEqual(settingsTouchedOnLoad(program), []);
});

test('the load check sees nested and multiline bindings but allows deferred ones', () => {
  const listen = "els.languageInput?.addEventListener('change', save);";
  for (const source of [
    listen,
    `if (ready) {\n  ${listen}\n}`,
    `{\n  for (const type of types) {\n    ${listen}\n  }\n}`,
    "window\n  .addEventListener('x',\n    els\n      .languageInput);",
    `(() => {\n  ${listen}\n})();`,
    "if (ready) {\n  document.getElementById('languageInput').focus();\n}"
  ]) assert.deepEqual(settingsTouchedOnLoad(parse(source)), ['languageInput'], source);
  for (const source of [
    `function bind() {\n  ${listen}\n}`,
    `const bind = () => {\n  ${listen}\n};`,
    `els.settingsButton.addEventListener('click', () => { ${listen} });`
  ]) assert.deepEqual(settingsTouchedOnLoad(parse(source)), [], source);
});

test('account owners start once settings exist', async () => {
  const body = functionNode('init').body.body.map(sourceOf);
  const load = body.findIndex((/** @type {string} */ text) => text.startsWith('state.settings = await'));
  const starts = body.findIndex((/** @type {string} */ text) => text.includes('owner.start'));
  assert.ok(load >= 0 && starts > load);
  assert.equal(app.split('owner.start').length, 2);

  // The lists go straight into state.settings, so one that arrives first is lost.
  /** @type {any} */
  const state = { settings: null };
  const accounts = { antigravity: [{ id: 'a' }], mimo: [{ id: 'm' }], workbuddy: [{ id: 'w' }] };
  const tokenMonitor = Object.fromEntries(Object.entries(accounts).map(([id, list]) => [id, {
    accounts: async () => list, onAccounts() {}, cliAccounts: async () => ({ ok: true, accounts: [] })
  }]));
  const host = {
    window: { tokenMonitor }, document: { getElementById: () => null }, initial: {}, getSettings: () => state.settings,
    isSettingsSurfaceVisible: () => false, renderSettingsSummaries() {}, t: (/** @type {string} */ key) => key
  };
  const legacyAccountOwners = Object.fromEntries(Object.keys(accounts).map(id =>
    [id, require(path.join(renderer, `limits/providerOwners/${id}`)).create(host)]));
  await vm.runInNewContext(`(async () => { ${body[load]}\n${body[starts]} })()`, {
    state, legacyAccountOwners, window: { tokenMonitor: { getSettings: async () => ({}) } }
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(state.settings.antigravityManagedAccounts, accounts.antigravity);
  assert.deepEqual(state.settings.mimoManagedAccounts, accounts.mimo);
  assert.deepEqual(state.settings.workbuddyManagedAccounts, accounts.workbuddy);
});

test('the subscription editor mounts Settings first, and leaves it closed', () => {
  /** @type {any} */
  const els = {};
  const seen = vm.runInNewContext(`${sourceOf(functionNode('showSubscriptionEditor'))}
    const seen = [];
    const subscriptionEditorOpen = () => false;
    const mountSettings = () => { els.subscriptionEditorHost = {}; };
    const mountSubscriptionEditor = start => seen.push(start.id, Boolean(els.subscriptionEditorHost));
    const positionSubscriptionEditor = () => {}, openSubscriptionEditor = () => seen.push('open');
    showSubscriptionEditor({ id: 'plan' });
    seen.join()`, { els });
  assert.equal(seen, 'plan,true,open');
  assert.doesNotMatch(sourceOf(functionNode('mountSettings')), /settingsPanel|settings-open/);
});

test('lazy Settings translates Cursor desktop import for the host platform before binding the switch', () => {
  assert.match(markup, /for="cursorKeychainInput"[^>]+data-i18n="settings\.cursor\.keychain"/);
  assert.match(markup, /id="cursorKeychainNote"[^>]+data-i18n="settings\.cursor\.keychainNote"/);
  assert.equal(html.slice(0, start).includes('id="cursorKeychainInput"'), false);
  const mount = sourceOf(functionNode('mountSettings'));
  assert.match(mount, /i18n\.applyTranslations\(markup\.content, currentLocale\(\), state\.appInfo\?\.platform\);\s*markup\.replaceWith\(markup\.content\);[\s\S]*setupCursorAccountUI\(\);/);
});
