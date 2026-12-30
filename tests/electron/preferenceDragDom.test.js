'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { normalizeViewPatch, readViewPreferences } = require('../../src/electron/settings/viewPreferences.mts');
const { desktopSettings } = require('../fixtures/desktopSettings');
const vm = require('node:vm');

const rendererDir = path.join(__dirname, '..', '..', 'src', 'electron', 'renderer');

function readRendererFile(name) {
  return fs.readFileSync(path.join(rendererDir, name), 'utf8');
}

function functionBody(source, name, nextName) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} function should exist`);
  const end = source.indexOf(`function ${nextName}(`, start);
  assert.notEqual(end, -1, `${nextName} function should follow ${name}`);
  return source.slice(start, end);
}

test('tool diagnostics summarize complete health and render three semantic groups', () => {
  const app = readRendererFile('app.js');
  const css = readRendererFile('styles.css');
  const summary = functionBody(app, 'settingsSectionSummary', 'renderSettingsSummaries');
  const group = functionBody(app, 'clientHealthGroup', 'localDayKey');
  const actions = functionBody(app, 'clientHealthActions', 'clientHealthPanel');
  const panel = functionBody(app, 'clientHealthPanel', 'localWslStatus');
  const statsStart = app.indexOf('function renderStatsUpdate(');
  const statsEnd = app.indexOf('const statsRenderScheduler', statsStart);
  assert.notEqual(statsStart, -1);
  assert.notEqual(statsEnd, -1);
  const stats = app.slice(statsStart, statsEnd);

  assert.match(summary, /clientHealthCountsForTracked\([\s\S]*localClientHealth\(\)[\s\S]*enabledClientSet\(\)/);
  assert.match(summary, /if \(counts\) return t\('settings\.summary\.toolsHealth'/);
  assert.match(summary, /return t\('settings\.summary\.tools'/);
  assert.match(group, /group\.id === 'source'/);
  assert.match(group, /group\.id === 'collection'/);
  assert.match(group, /pathInfo\.exists \? ' found' : pathInfo\.pending \? ' pending'/);
  assert.match(actions, /role', 'status'/);
  assert.match(actions, /aria-live', 'polite'/);
  assert.match(actions, /state\.clientRescans\.snapshot\(clientId\)/);
  assert.match(actions, /state\.clientRescans\.begin\(clientId\)/);
  assert.match(actions, /state\.clientRescans\.finish\(clientId, requestId, succeeded,/);
  assert.match(actions, /rescan\.disabled = rescanState\.pending/);
  assert.match(panel, /for \(const group of detail\.groups\)/);
  assert.match(panel, /note\.group === group\.id/);
  assert.match(stats, /renderSettingsSummaries\(\)/);
  assert.match(cssRule(css, '.tool-health-group'), /grid-template-columns:\s*58px minmax\(0,\s*1fr\)/);
  assert.match(cssRule(css, '.tool-health-group + .tool-health-group'), /border-top/);
  assert.match(cssRule(css, '.tool-health-action.is-repair'), /color:\s*var\(--orange\)/);
});

test('tool diagnostics bind source values to the full health snapshot key', () => {
  const app = readRendererFile('app.js');
  const identity = functionBody(app, 'clientSourcesIdentity', 'exactLocalClientSources');
  const exactReader = functionBody(app, 'exactLocalClientSources', 'localClientSources');
  const reader = functionBody(app, 'localClientSources', 'loadClientSources');
  const loader = functionBody(app, 'loadClientSources', 'refillOpenClientHealthPanel');
  const expand = functionBody(app, 'setClientHealthExpanded', 'clientPeriodUsage');
  const actions = functionBody(app, 'clientHealthActions', 'clientHealthPanel');
  const panel = functionBody(app, 'clientHealthPanel', 'localWslStatus');

  assert.match(identity, /deviceId[\s\S]*clientId[\s\S]*observedAt/);
  assert.match(identity, /clientHealthPresentationApi\.hasClientHealth\(health, id\)/);
  assert.match(exactReader, /clientSourceCacheApi\.readClientSources/);
  assert.match(reader, /state\.clientSourcesKey === key[\s\S]*readLatestClientSources/);
  assert.match(loader, /clientSourcesPanelKey\(panelId\)/);
  assert.doesNotMatch(loader, /deleteClientSources/);
  assert.match(loader, /clientSourceCacheApi\.writeClientSources/);
  assert.match(loader, /catch[\s\S]*state\.clientSourcesKey = ''[\s\S]*refillOpenClientHealthPanel\(\)/);
  assert.match(loader, /return true;/);
  assert.match(expand, /if \(open\)[\s\S]*loadClientSources\(row\.dataset\.client, \{ force \}\)/);
  assert.match(actions, /succeeded = await window\.tokenMonitor\.rescanClient\(clientId\) === true/);
  assert.match(actions, /detail\?\.notes\?\.some\(\(note\) => note\.code === 'sync-lock-present'\)/);
  assert.match(actions, /window\.confirm\(t\('settings\.tools\.health\.repairConfirm'\)\)/);
  assert.match(actions, /window\.tokenMonitor\.repairClientSyncLock\(clientId\)/);
  assert.match(actions, /repair\.id = `toolHealthRepair-\$\{clientId\}`/);
  assert.match(actions, /window\.tokenMonitor\.revealClientSyncLock\(clientId\)/);
  assert.match(actions, /revealLock\.id = `toolHealthRevealLock-\$\{clientId\}`/);
  assert.match(actions, /if \(succeeded\) loadClientSources/);
  assert.match(actions, /rescan\.id = `toolHealthRescan-\$\{clientId\}`/);
  assert.match(actions, /reveal\.id = `toolHealthReveal-\$\{clientId\}`/);
  assert.match(actions, /exactLocalClientSources\(clientId\)/);
  assert.match(panel, /clientHealthActions\(id,/);
  assert.doesNotMatch(app, /clientSourceIds/);
});

function cssRule(source, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = source.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  assert.ok(match, `${selector} rule should exist`);
  return match[1];
}

const settingsIconAssets = {
  general: 'general.svg',
  main: 'main.svg',
  window: 'window.svg',
  appearance: 'appearance.svg',
  tools: 'collection.svg',
  limits: 'limits.svg',
  sync: 'sync.svg'
};

test('preference drag only selects sortable rows, not nested controls', () => {
  const body = functionBody(readRendererFile('app.js'), 'preferenceRows', 'applyPreferenceOrder');
  assert.match(body, /\.tool-preference-row\[data-client\]/);
  assert.match(body, /\.limit-provider-row\[data-provider\]/);
  assert.match(body, /\.view-preference-row\[data-view\]/);
  assert.match(body, /\.home-module-preference-row\[data-home-module\]/);
  assert.match(body, /\.home-limit-provider-row\[data-home-limit-provider\]/);
  assert.match(body, /\.status-provider-row\[data-status-provider\]/);
  assert.doesNotMatch(body, /querySelectorAll\(`\\\[data-\$\{attr\}\\\]`\)/);
});

test('main-screen rows use transform drag while retaining their handles', () => {
  const app = readRendererFile('app.js');
  const css = readRendererFile('styles.css');
  assert.match(css, /\.view-preference-row,[\s\S]*?\.status-provider-row \{[\s\S]*?transform: translateY\(calc\(var\(--drag-y, 0px\) \+ var\(--drag-shift, 0px\)\)\)/);
  assert.doesNotMatch(cssRule(css, '.preference-order-handle'), /transition:\s*transform/);
  const handle = functionBody(app, 'createPreferenceOrderHandle', 'expandedPreferenceSubgroups');
  assert.match(handle, /addEventListener\('keydown'/);
  assert.doesNotMatch(handle, /addEventListener\('pointerdown'/);
  assert.doesNotMatch(app, /TokenMonitorPreferenceDragSort|startPreferenceDrag|preferenceDrag =/);
});

test('tool preference controls place compact actions beside the note without duplicate headers', () => {
  const app = readRendererFile('app.js');
  const body = functionBody(app, 'renderToolPreferencesNow', 'connectLimitProviderCheckboxName');
  const html = readRendererFile('index.html');
  const group = html.match(/<div class="settings-subgroup settings-tools-subgroup">[\s\S]*?<div id="clientDisplayList"/)?.[0] || '';
  assert.match(html, /<div class="settings-group settings-collapsible-group settings-tools-group"/);
  assert.match(group, /<div class="settings-note-row">/);
  assert.match(group, /<p class="settings-note" data-i18n="settings\.tools\.note">[\s\S]*?<div class="tool-header-actions">/);
  assert.match(group, /<div class="tool-header-actions">/);
  assert.match(group, /class="tool-header-action"/);
  assert.doesNotMatch(group, /settings-tools-header/);
  assert.doesNotMatch(group, /settings\.tools\.title/);
  assert.doesNotMatch(group, /<div class="settings-actions tool-settings-actions">/);
  assert.doesNotMatch(group, /class="tool-preference-head"/);
  assert.doesNotMatch(group, /tool-preference-legend-/);

  const css = readRendererFile('styles.css');
  assert.match(cssRule(css, '.settings-note-row'), /grid-template-columns:\s*minmax\(0,\s*1fr\) auto/);
  assert.match(cssRule(css, '.settings-note-row'), /align-items:\s*center/);
  // The name area leads; visibility, pin, status and the track switch sit on
  // the right, with the status against the switch.
  assert.match(cssRule(css, '.tool-preference-row'), /grid-template-columns:\s*minmax\(0,\s*1fr\) auto/);
  // Other preference lists keep their grid cells; only this row flexes.
  assert.match(cssRule(css, '.tool-preference-actions'), /display:\s*contents/);
  assert.match(cssRule(css, '.tool-preference-row > .tool-preference-actions'), /display:\s*flex/);
  assert.match(body, /actions\.append\(visibility, pin\);\n\s*if \(statusTag\) actions\.append\(statusTag\);\n\s*actions\.append\(track\);/);
  assert.match(body, /row\.append\(main, actions(?:, panel)?\);/);
  assert.match(body, /main\.append\(disclosure, labelGroup\);/);
  assert.doesNotMatch(css, /\.tool-preference-head/);
  assert.doesNotMatch(css, /\.tool-preference-legend-/);
});

test('tool preference rows include compact per-tool pin controls', () => {
  const body = functionBody(readRendererFile('app.js'), 'renderToolPreferences', 'renderLimitProviderCheckboxes');
  assert.match(body, /tool-pin-button/);
  assert.match(body, /settings\.tools\.pinClient/);
  assert.match(body, /settings\.tools\.unpinClient/);
  assert.match(body, /onClientPinnedToggle/);
});

test('tool preference rows drag from the row itself, not a handle', () => {
  const app = readRendererFile('app.js');
  const body = functionBody(app, 'renderToolPreferencesNow', 'connectLimitProviderCheckboxName');
  assert.doesNotMatch(body, /createPreferenceOrderHandle/);
  // The row the controller is told to look for is the row this builds.
  assert.match(body, /row\.className = 'tool-preference-row';/);
  assert.match(body, /row\.dataset\.client = id;/);
  assert.match(body, /row\.addEventListener\('pointerdown', \(event\) => clientPreferenceRowDrag\.startRowDrag\(event, id\)\);/);
  // The keyboard reorder entry point moves onto the track checkbox, keys unchanged.
  assert.match(body, /trackInput\.setAttribute\('aria-keyshortcuts', 'ArrowUp ArrowDown Home End'\);/);
  assert.match(body, /trackInput\.addEventListener\('keydown', \(event\) => onPreferenceOrderKeydown\(event, 'client', id\)\);/);

  // The handle was the only affordance, so the section note has to say it.
  const html = readRendererFile('index.html');
  assert.match(html, /data-i18n="settings\.tools\.note">[^<]*Drag a row to reorder\./);
  const i18n = readRendererFile('i18n.js');
  assert.doesNotMatch(i18n, /'settings\.tools\.reorderClient':/);
});

// Token-only stats pushes keep the live rows and expanded panel in place; health
// changes refill only the open panel instead of rebuilding the whole tool list.
test('the tool list skips unchanged row renders and refreshes only open health details', () => {
  const app = readRendererFile('app.js');
  const defer = functionBody(app, 'renderToolPreferences', 'toolPreferenceRenderSignature');
  assert.match(defer, /if \(clientPreferenceRowDrag\.deferRender\(\)\) return;/);
  assert.match(defer, /return preserveSettingsPanelScroll\(renderToolPreferencesNow\);/);

  const signature = functionBody(app, 'toolPreferenceRenderSignature', 'renderToolPreferencesNow');
  assert.match(signature, /String\(pendingTrackedClients\(\) \|\| ''\)\.split\(','\)[^\n]*\.sort\(\)/);
  assert.match(signature, /state\.settings\?\.customScanPaths/);
  assert.doesNotMatch(signature, /trackedClients/);
  assert.match(signature, /healthRows: KNOWN_CLIENTS\.map/);
  assert.match(signature, /health\?\.clients\?\.\[id\]\?\.overall/);
  assert.doesNotMatch(signature, /periods/);

  const expanded = functionBody(app, 'setClientHealthExpanded', 'clientPeriodUsage');
  assert.match(expanded, /function setClientHealthExpanded\(clientId, options = \{\}\)/);
  assert.match(
    expanded,
    /const force = options\.refreshPlaceholder === true[\s\S]*clientHealthPresentationApi\.hasClientHealth\(localClientHealth\(\), row\.dataset\.client\)[\s\S]*loadClientSources\(row\.dataset\.client, \{ force \}\)/
  );

  const body = functionBody(app, 'renderToolPreferencesNow', 'connectLimitProviderCheckboxName');
  const fill = functionBody(app, 'fillClientHealthPanel', 'clientHealthGroup');
  const healthGroup = functionBody(app, 'clientHealthGroup', 'clientHealthPanel');
  assert.match(body, /state\.toolPreferenceRenderSignature === renderSignature/);
  assert.match(body, /state\.toolPreferenceDetailSignature !== detailSignature/);
  assert.match(body, /state\.settings\?\.currencyRatesEffective \|\| null/);
  assert.match(body, /state\.toolPreferenceSourceSignature !== sourceSignature/);
  assert.match(body, /loadClientSources\(state\.clientHealthExpanded\);\s*refillOpenClientHealthPanel\(\);/);
  assert.match(body, /else \{\s*refillOpenClientHealthPanel\(\);\s*\}/);
  assert.match(body, /const detail = clientHealthDetailFor\(id\);/);
  assert.match(healthGroup, /state\.appInfo\?\.customScanClientIds\?\.includes\(clientId\)/);
  assert.match(healthGroup, /addCustomScanPath/);
  assert.match(healthGroup, /tool-health-source-remove/);
  assert.match(body, /visibility\.id = `toolVisibility-\$\{id\}`/);
  assert.match(body, /pin\.id = `toolPin-\$\{id\}`/);
  assert.match(body, /const focusedId = document\.activeElement\?\.id \|\| ''/);
  assert.match(body, /restoreSettingsListFocus\(focusedId\);/);
  assert.match(body, /return;/);
  assert.doesNotMatch(body, /replaceChildren/);
  assert.match(
    body,
    /main\.addEventListener\('click', \(\) => \{[\s\S]*const open = state\.clientHealthExpanded !== id;[\s\S]*setClientHealthExpanded\(open \? id : '', \{ refreshPlaceholder: open \}\);/
  );
  const wiring = app.slice(app.indexOf('const clientPreferenceRowDrag = '), app.indexOf('function renderToolPreferences('));
  assert.match(wiring, /setExpanded: setClientHealthExpanded,/);
  assert.doesNotMatch(wiring, /refreshPlaceholder/);
  assert.match(fill, /patchRenderedNode\(current, next\)/);
  assert.match(fill, /else container\.replaceChildren\(next\)/);

  const localSources = functionBody(app, 'localClientSources', 'loadClientSources');
  assert.match(localSources, /exactLocalClientSources\(clientId\)/);
  assert.match(localSources, /const pendingSources = key && \(state\.clientSourcesKey === key/);
  assert.match(localSources, /exactSources \?\? clientSourceCacheApi\.readLatestClientSources/);
  assert.match(localSources, /exists: false, pending: true/);
});

test('the tool preference row carries the drag transform contract', () => {
  const css = readRendererFile('styles.css');
  const row = cssRule(css, '.tool-preference-row');
  assert.match(row, /position: relative;/);
  assert.match(row, /touch-action: pan-y;/);
  assert.match(row, /transform: translateY\(calc\(var\(--drag-y, 0px\) \+ var\(--drag-shift, 0px\)\)\);/);
  assert.match(row, /transform 170ms cubic-bezier\(0\.22, 1, 0\.36, 1\)/);
  assert.doesNotMatch(cssRule(css, '.tool-preference-row.dragging'), /transform \d/);
  assert.match(css, /\.tool-preference-list\.drag-active \.tool-preference-row:not\(\.dragging\) \{ opacity: 0\.78; \}/);
});

test('a press on the tool row own controls never arms a drag', () => {
  const app = readRendererFile('app.js');
  // The checkbox sits inside a label, which is a hit target of its own.
  assert.match(app, /const CLIENT_PREFERENCE_DRAG_EXCLUDED = 'button:not\(\.tool-preference-main\), input, select, textarea, a, label, \.accordion-animated-container';/);
  const wiring = app.slice(app.indexOf('const clientPreferenceRowDrag = '), app.indexOf('function renderToolPreferences('));
  assert.match(wiring, /dragExcluded: CLIENT_PREFERENCE_DRAG_EXCLUDED,/);
  assert.match(wiring, /rowSelector: ':scope > \.tool-preference-row\[data-client\]',/);
  assert.match(wiring, /idKey: 'client',/);
  assert.match(wiring, /preserveScroll: preserveSettingsPanelScroll,/);
  assert.match(wiring, /applyOrder: \(order\) => applyPreferenceOrder\('client', order\),/);
  assert.match(wiring, /requestRender: \(\) => renderToolPreferences\(\)/);
  // The pin/order decision is made once, by the shared module, and travels from
  // the mirror to the save; onPreferenceOrderCommit would compare against the
  // value the mirror just wrote and drop it.
  assert.match(wiring, /const merged = settingsListFilterApi\.mergeSubsetOrder\(full, order\);/);
  assert.match(wiring, /qoderDisplayApi\.orderCommit\(merged, KNOWN_CLIENTS, state\.settings\?\.clientDisplayOrder, state\.settings\?\.pinnedClients, id\)/);
  assert.match(wiring, /persistOrder: \(_order, _id, patch\) => void saveSettings\(patch\)/);
  assert.doesNotMatch(wiring, /onPreferenceOrderCommit\(/);
});

test('all four Main Screen lists use the shared controller from their handles', () => {
  const app = readRendererFile('app.js');
  const wiring = functionBody(app, 'createMainPreferenceRowDrag', 'deferMainPreferenceRender');
  assert.match(wiring, /rowDragControllerApi\.createRowDragController/);
  assert.match(wiring, /dragExcluded: MAIN_PREFERENCE_DRAG_EXCLUDED/);
  assert.match(wiring, /dragStartSelector: '\.preference-order-handle'/);
  assert.match(wiring, /mirrorOrder:[\s\S]*?state\.settings = \{ \.\.\.state\.settings, \[settingKey\]: value \}/);
  assert.match(wiring, /persistOrder:[\s\S]*?saveSettings\(\{ \[settingKey\]: value \}\)/);

  for (const [controller, renderer, id] of [
    ['viewPreferenceRowDrag', 'createMainViewRow', 'view'],
    ['homeModulePreferenceRowDrag', 'renderHomeSettingsList', 'homeModule'],
    ['homeLimitProviderRowDrag', 'renderHomeLimitProviderList', 'homeLimitProvider'],
    ['statusProviderRowDrag', 'renderServiceProviderList', 'statusProvider']
  ]) {
    const start = app.indexOf(`function ${renderer}(`);
    const next = app.indexOf('\nfunction ', start + 10);
    const body = app.slice(start, next);
    assert.match(body, new RegExp(`row\\.addEventListener\\('pointerdown',[\\s\\S]*?${controller}\\.startRowDrag\\(event, id\\)`));
    assert.match(body, new RegExp(`createPreferenceOrderHandle\\(\\{ kind: '${id}'`));
  }

  // Hidden views are not rendered in the ordered list; the drop keeps their slots.
  assert.match(wiring, /if \(kind === 'view'\) \{[\s\S]*?settingsListFilterApi\.mergeSubsetOrder\(/);

  assert.match(app, /const MAIN_PREFERENCE_DRAG_EXCLUDED = 'button:not\(\.preference-order-handle\), input, select, textarea, a, label, \.accordion-animated-container';/);
  assert.match(app, /if \(deferMainPreferenceRender\(\)\) return;/);
});

test('Main Screen drag keeps expandable rows and their panels together', () => {
  const app = readRendererFile('app.js');
  const apply = functionBody(app, 'applyPreferenceOrder', 'createPreferenceOrderHandle');
  assert.doesNotMatch(apply, /homeSettingsContainer/, 'views no longer carry panels in the nav');
  assert.match(apply, /HOME_MODULE_SUBGROUPS\[id\]\?\.\[1\]/);
  assert.match(apply, /if \(companion\) list\.insertBefore\(companion, tail\)/);

  const expand = functionBody(app, 'setPreferenceSubgroupsExpanded', 'togglePreferenceSubgroup');
  assert.match(expand, /state\[stateKey\] = open/);
  assert.match(expand, /classList\.toggle\('hidden', !open\)/);
  assert.match(app, /getExpanded: \(\) => expandedPreferenceSubgroups\(HOME_MODULE_SUBGROUPS\)/);
});

test('Main Screen pairs the switcher views with the selected view settings', () => {
  const html = readRendererFile('index.html');
  const group = html.match(/<div class="settings-subgroup settings-main-screen-group">[\s\S]*?<div class="settings-subgroup main-numbers-group">/)?.[0] || '';
  assert.match(html, /<div class="settings-group settings-collapsible-group settings-main-group"/);
  assert.match(group, /<nav class="main-view-nav"[^>]*>\s*<div id="viewDisplayList" class="main-view-list"><\/div>/);
  assert.match(group, /<div id="hiddenViewGroup" class="main-view-hidden-group" hidden>[\s\S]*?<div id="hiddenViewList" class="main-view-list"><\/div>/);
  assert.match(group, /id="resetViewDisplayOrderButton"/);
  assert.match(group, /<div id="mainViewInspector" class="main-view-inspector"><\/div>/);
  assert.doesNotMatch(group, /id="showAllViewsButton"/);

  const app = readRendererFile('app.js');
  const render = functionBody(app, 'renderViewPreferences', 'renderMainViewInspector');
  // Only the switcher's own views are ordered; hidden and disabled ones sit below.
  assert.match(render, /const shownIds = new Set\(shownViewDisplayOrder\(\).shown\)/);
  assert.match(render, /els\.viewDisplayList\.replaceChildren\(\.\.\.shown\.map\(\(view\) => row\(view, true\)\)\)/);
  assert.match(render, /els\.hiddenViewList\?\.replaceChildren\(\.\.\.off\.map\(\(view\) => row\(view, false\)\)\)/);
  assert.match(render, /if \(!views\.some\(\(\{ id \}\) => id === state\.mainSettingsView\)\) state\.mainSettingsView = 'home'/);
  const row = functionBody(app, 'createMainViewRow', 'renderViewPreferences');
  assert.match(row, /tab\.setAttribute\('aria-controls', 'mainViewInspector'\)/);
  assert.match(row, /if \(selected\) tab\.setAttribute\('aria-current', 'true'\)/);
  assert.match(row, /createPreferenceOrderHandle\(\{ kind: 'view'/);
  assert.match(row, /settings\.views\.showView/);
  const inspector = functionBody(app, 'renderMainViewInspector', 'homeLimitProviders');
  // The switch lives in the header; its subtitle names its state or why it is locked.
  assert.match(inspector, /visibilityInput\.setAttribute\('aria-label', t\('settings\.views\.showInSwitcher'\)\)/);
  assert.match(inspector, /header\.append\(badge, heading, visibilityInput\)/);
  assert.match(inspector, /visibilityInput\.setAttribute\('aria-describedby', subtitle\.id\)/);
  // The last visible view cannot be switched off.
  assert.match(inspector, /visibilityInput\.disabled = lastVisible \|\| unavailable/);
  assert.match(inspector, /settings\.views\.lastVisible/);
  assert.match(inspector, /settings\.views\.limitsUnavailable/);
  assert.match(inspector, /const settings = MAIN_VIEW_SETTINGS\[view\.id\]/);
  // Each visit starts on Home.
  assert.match(functionBody(app, 'openSettingsPanel', 'openViewFromTray'), /resetMainViewSettings\(\)/);
  assert.match(functionBody(app, 'resetMainViewSettings', 'openSettingsPanel'), /state\.mainSettingsView = 'home';/);
});

test('unavailable Limits does not let the last visible view be hidden', () => {
  const app = readRendererFile('app.js');
  const disabled = functionBody(app, 'disabledViewIds', 'hiddenHomeModuleSet');
  const render = functionBody(app, 'renderViewPreferences', 'renderMainViewInspector');
  const order = app.slice(app.indexOf('function shownViewDisplayOrder('), app.indexOf('async function onViewDisplayMove('));
  const shown = [];
  const hidden = [];
  const inspectors = [];
  const options = ['home', 'limits', 'status'].map((id) => ({ id }));
  const context = {
    VIEW_DISPLAY_OPTIONS: options, viewDisplayOptions: () => options,
    viewDisplayPreferencesApi: require('../../src/electron/renderer/viewDisplayPreferences'),
    state: { mainSettingsView: 'home', settings: { hiddenViews: 'status' } },
    document: { activeElement: null },
    els: {
      viewDisplayList: { replaceChildren: (...rows) => shown.push(rows) },
      hiddenViewList: { replaceChildren: (...rows) => hidden.push(rows) }
    },
    deferMainPreferenceRender: () => false,
    effectiveViewDisplayOrderValue: () => 'home,limits,status',
    hiddenViewSet: () => new Set(['status']),
    limitViewAvailable: () => false,
    createMainViewRow: ({ id }) => id,
    renderMainViewInspector: ({ id }, flags) => inspectors.push([id, flags.lastVisible, flags.unavailable])
  };
  vm.runInNewContext(`${disabled}\n${order}\n${render}\nrenderViewPreferences(); state.mainSettingsView = 'limits'; renderViewPreferences();`, context);
  assert.deepEqual(shown.at(-1), ['home']);
  assert.deepEqual(hidden.at(-1), ['limits', 'status']);
  assert.deepEqual(inspectors, [['home', true, false], ['limits', false, true]]);
  assert.equal(context.state.settings.hiddenViews, 'status');
  context.state.settings.hiddenViews = 'home,status';
  context.state.mainSettingsView = 'home';
  vm.runInNewContext('renderViewPreferences();', context);
  assert.deepEqual(shown.at(-1), ['home'], 'the runtime fallback stays in the shown list');
  assert.deepEqual(inspectors.at(-1), ['home', true, false]);
  assert.equal(context.state.settings.hiddenViews, 'home,status', 'fallback does not rewrite preferences');
});

test('keyboard reordering moves a view among the shown views and keeps hidden slots', async () => {
  const app = readRendererFile('app.js');
  const source = app.slice(app.indexOf('// Settings reorder only the views in the switcher'), app.indexOf('async function onHomeModuleVisibilityToggle('));
  const saves = [];
  const context = {
    VIEW_DISPLAY_OPTIONS: ['home', 'limits', 'tool', 'status', 'model'].map((id) => ({ id })),
    viewDisplayPreferencesApi: require('../../src/electron/renderer/viewDisplayPreferences'),
    settingsListFilterApi: require('../../src/electron/renderer/settingsListFilter'),
    effectiveViewDisplayOrderValue: () => saves.at(-1)?.viewDisplayOrder || 'home,limits,tool,status,model',
    state: { settings: { hiddenViews: 'status' } },
    disabledViewIds: () => [],
    saveSettings: async (patch) => { saves.push(patch); }
  };
  vm.runInNewContext(`${source}\nthis.move = onViewDisplayMove; this.reorder = onViewDisplayReorder;`, context);
  await context.move('model', 'up');
  assert.equal(saves.at(-1).viewDisplayOrder, 'home,limits,model,status,tool', 'model swaps with tool, status stays in its slot');
  await context.reorder('home', Number.MAX_SAFE_INTEGER);
  assert.equal(saves.at(-1).viewDisplayOrder, 'limits,model,tool,status,home');
  const count = saves.length;
  await context.move('limits', 'up');
  await context.reorder('status', 0);
  assert.equal(saves.length, count, 'a move to the same slot or of a hidden view writes nothing');
});

test('a view that becomes unavailable during a drag keeps its saved slot', () => {
  const app = readRendererFile('app.js');
  const source = app.slice(app.indexOf('function createMainPreferenceRowDrag('), app.indexOf('const viewPreferenceRowDrag ='));
  const context = {
    rowDragControllerApi: { createRowDragController: (options) => options },
    verticalDragSortApi: {},
    MAIN_PREFERENCE_DRAG_EXCLUDED: '',
    preserveSettingsPanelScroll: () => {},
    shownViewDisplayOrder: () => ({ order: ['home', 'limits', 'tool'], shown: ['home', 'tool'] }),
    settingsListFilterApi: require('../../src/electron/renderer/settingsListFilter'),
    state: { settings: {} }
  };
  assert.equal(vm.runInNewContext(`${source}\ncreateMainPreferenceRowDrag({ kind: 'view', settingKey: 'viewDisplayOrder' }).mirrorOrder(['tool', 'home', 'limits']);`, context),
    'tool,limits,home');
});

test('settings page uses collapsible icon sections with summaries', () => {
  const html = readRendererFile('index.html');
  assert.match(html, /class="settings-section-toggle"/);
  assert.match(html, /class="settings-section-icon settings-section-icon-general"/);
  assert.match(html, /class="settings-section-icon settings-section-icon-main"/);
  assert.match(html, /class="settings-section-icon settings-section-icon-window"/);
  assert.match(html, /class="settings-section-icon settings-section-icon-tools"/);
  assert.match(html, /class="settings-section-icon settings-section-icon-limits"/);
  assert.match(html, /class="settings-section-icon settings-section-icon-sync"/);
  assert.doesNotMatch(html, /data-settings-section="accounts"/);
  assert.match(html, /id="accountsSettingsDetails" class="hidden" aria-hidden="true"/);
  assert.match(html, /id="generalSettingsSummary"/);
  assert.match(html, /id="mainSettingsSummary"/);
  assert.match(html, /id="windowSettingsSummary"/);
  assert.match(html, /id="toolsSettingsSummary"/);
  assert.match(html, /id="limitsSettingsSummary"/);
  assert.match(html, /data-settings-section="general"/);
  assert.match(html, /data-settings-section="main"/);
  assert.match(html, /data-settings-section="window"/);
  assert.match(html, /data-settings-section="appearance"/);
  assert.match(html, /data-settings-section="tools"/);
  assert.match(html, /id="appearanceSettingsSummary"/);
  assert.match(html, /aria-controls="generalSettingsDetails"/);
  assert.match(html, /aria-controls="mainSettingsDetails"/);
  assert.match(html, /aria-controls="windowSettingsDetails"/);
  assert.match(html, /aria-controls="appearanceSettingsDetails"/);

  const app = readRendererFile('app.js');
  assert.match(app, /setupSettingsSections/);
  assert.match(app, /renderSettingsSummaries/);
  assert.match(app, /settingsSectionSummary/);
  assert.match(app, /for \(const other of SETTINGS_SECTION_IDS\)/);
  assert.doesNotMatch(app, /'limits', 'accounts', 'sync'/);
  assert.doesNotMatch(app, /viewsSettingsSummary/);
  assert.doesNotMatch(app, /orderAccountProviderGroups/);

  const css = readRendererFile('styles.css');
  const i18n = readRendererFile('i18n.js');
  assert.match(css, /\.settings-section-toggle/);
  assert.match(css, /\.settings-section-icon/);
  assert.match(css, /\.settings-section-summary/);
  assert.doesNotMatch(css, /\.settings-section-icon-accounts/);
  assert.doesNotMatch(i18n, /settings\.(?:sections|summary)\.accounts/);
  assert.equal(fs.existsSync(path.join(rendererDir, 'icons', 'settings', 'accounts.svg')), false);
  assert.doesNotMatch(readRendererFile('icons/THIRD_PARTY_NOTICES.md'), /settings\/accounts\.svg/);
  assert.match(cssRule(css, '.settings-section-icon'), /mask:\s*var\(--settings-section-icon-url\)/);
  for (const [section, asset] of Object.entries(settingsIconAssets)) {
    assert.match(cssRule(css, `.settings-section-icon-${section}`), new RegExp(`icons/settings/${asset}`));
    assert.ok(fs.existsSync(path.join(rendererDir, 'icons', 'settings', asset)), `${asset} should be local`);
  }
});

test('main section holds views; appearance is its own section; window holds behavior and presence', () => {
  const html = readRendererFile('index.html');

  const main = html.slice(
    html.indexOf('<div id="mainSettingsDetails"'),
    html.indexOf('<div class="settings-group settings-collapsible-group settings-window-section-group"')
  );
  assert.notEqual(main, '', 'main section should exist');
  assert.ok(main.indexOf('settings-main-screen-group') >= 0, 'main screen group should be first-class');
  assert.doesNotMatch(main, /settings-appearance-type/, 'appearance moved out of main');
  assert.match(main, /id="viewDisplayList"/);
  assert.match(main, /id="currencyInput"/);
  assert.doesNotMatch(main, /id="historyEnabledInput"/);
  assert.doesNotMatch(main, /settings\.language\.title/);

  // Appearance is now a top-level section between window and tools, holding the
  // moved glass/zoom controls plus the theme and vendor colour pickers.
  const appearance = html.slice(
    html.indexOf('<div id="appearanceSettingsDetails"'),
    html.indexOf('<div class="settings-group settings-collapsible-group settings-tools-group"')
  );
  assert.notEqual(appearance, '', 'appearance section should exist');
  assert.match(appearance, /name="systemGlassOption" value="system"/);
  assert.match(appearance, /name="systemGlassOption" value="off"/);
  assert.match(appearance, /id="glassInput"/);
  assert.match(appearance, /id="zoomInput"/);
  assert.match(appearance, /id="themePresetChips"/);
  assert.match(appearance, /id="themeCodeInput"/);
  assert.match(appearance, /id="applyThemeCodeButton"/);
  assert.match(appearance, /id="copyThemeCodeButton"/);
  assert.match(appearance, /id="themeCodeStatus"[^>]*aria-live="polite"/);
  assert.match(appearance, /id="themeAdvancedToggle"[^>]*aria-controls="themeAdvancedDetails"/);
  assert.match(appearance, /id="themeAdvancedDetails" class="cursor-settings-details hidden" inert/);
  assert.match(appearance, /id="themeVendorToggle"[^>]*aria-controls="themeVendorDetails"/);
  assert.match(appearance, /id="themeVendorDetails" class="cursor-settings-details hidden" inert/);

  const groupOrder = ['settings-theme-group', 'settings-appearance-material', 'settings-appearance-type',
    'settings-appearance-usage', 'settings-appearance-motion',
    'settings-appearance-vendors', 'appearanceLegacyGroup'];
  let previousGroup = -1;
  for (const name of groupOrder) {
    const index = appearance.indexOf(name);
    assert.ok(index > previousGroup, `${name} should follow the previous group`);
    previousGroup = index;
  }
  const palette = appearance.slice(appearance.indexOf('id="themeAdvancedDetails"'), appearance.indexOf('settings-appearance-material'));
  assert.match(palette, /id="themeColorGrid"/);
  assert.match(palette, /id="themeCodeInput"/);
  const vendorGroup = appearance.slice(appearance.indexOf('id="themeVendorGroup"'), previousGroup);
  assert.match(vendorGroup, /id="themeVendorDetails"[\s\S]*id="resetVendorColorsButton"/);
  assert.match(vendorGroup, /id="vendorColorList"/);
  const legacy = appearance.slice(previousGroup);
  assert.match(legacy, /id="appearanceLegacyToggle"[^>]*aria-controls="appearanceLegacyDetails"/);
  assert.match(legacy, /id="appearanceLegacyDetails" class="cursor-settings-details hidden" inert/);
  for (const id of ['swapSettingsRefreshInput', 'liveDotInput', 'toolIconsInput', 'titleIconInput']) {
    assert.ok(legacy.includes(`id="${id}"`));
    assert.ok(!appearance.slice(0, previousGroup).includes(`id="${id}"`));
  }

  const windowSection = html.slice(
    html.indexOf('<div id="windowSettingsDetails"'),
    html.indexOf('<div class="settings-group settings-collapsible-group settings-appearance-section-group"')
  );
  assert.notEqual(windowSection, '', 'window section should exist');
  const windowIndex = windowSection.indexOf('settings-window-group');
  const presenceIndex = windowSection.indexOf('settings-presence-group');
  assert.ok(windowIndex >= 0, 'window behavior group should be present');
  assert.ok(presenceIndex > windowIndex, 'floating and tray group should follow window');

  const windowGroup = windowSection.match(/<div class="settings-subgroup settings-window-group">[\s\S]*?<div class="settings-subgroup settings-presence-group">/)?.[0] || '';
  assert.match(windowGroup, /id="windowBehaviorInput"/);
  assert.match(windowGroup, /id="windowToggleShortcutValue"/);
  assert.doesNotMatch(windowGroup, /id="windowToggleShortcutNote"[^>]*data-i18n=/, 'shortcut feedback is translated by its state renderer');
  assert.doesNotMatch(windowGroup, /settings\.display\.windowTitle/);
  assert.doesNotMatch(windowGroup, /<div class="settings-group-header"><span data-i18n="settings\.display\.windowTitle">/);
  assert.doesNotMatch(windowGroup, /id="floatingBubbleInput"/);

  const presenceGroup = windowSection.slice(presenceIndex);
  assert.match(presenceGroup, /id="floatingBubbleInput"/);
  assert.match(presenceGroup, /id="edgeDockInput"/);
  assert.match(presenceGroup, /id="showTrayIconInput"/);
  assert.match(presenceGroup, /id="trayModeInput"/);
  assert.equal((presenceGroup.match(/value="limitsAllSessions"/g) || []).length, 2);

  const edgeDockIndex = presenceGroup.indexOf('id="edgeDockInput"');
  const floatingBubbleIndex = presenceGroup.indexOf('id="floatingBubbleInput"');
  assert.ok(edgeDockIndex < floatingBubbleIndex, 'Edge Dock should lead the secondary surface settings');

  const showTrayIconIndex = presenceGroup.indexOf('id="showTrayIconInput"');
  const trayIconOptionsIndex = presenceGroup.indexOf('id="trayIconOptions"');
  const trayTextIndex = presenceGroup.indexOf('id="trayContentInput"');
  const trayModeIndex = presenceGroup.indexOf('id="trayModeInput"');
  const trayIconOptionsCloseIndex = presenceGroup.indexOf('</div>\n              </div>', trayIconOptionsIndex);
  assert.ok(showTrayIconIndex >= 0, 'show tray icon toggle should be present');
  assert.ok(trayIconOptionsIndex > showTrayIconIndex, 'tray text options should belong to the tray icon toggle');
  assert.ok(trayTextIndex > trayIconOptionsIndex, 'tray text select should be inside tray icon options');
  assert.ok(trayModeIndex > trayIconOptionsIndex, 'tray-only mode should depend on the tray icon toggle');
  assert.ok(trayModeIndex < trayIconOptionsCloseIndex, 'tray-only mode should be inside tray icon options');
  // Hiding the Dock/taskbar entry is only recoverable through the tray icon, so
  // the toggle has to live inside the tray icon's options. It follows tray-only
  // mode and that mode's own note, which is only readable because the row is
  // hidden — not dimmed — whenever tray-only mode is on.
  const hideAppIconIndex = presenceGroup.indexOf('id="hideAppIconInput"');
  const trayOptionsIndex = presenceGroup.indexOf('id="trayOptions"');
  assert.ok(hideAppIconIndex > trayIconOptionsIndex, 'hiding the app icon should depend on the tray icon toggle');
  assert.ok(hideAppIconIndex < trayIconOptionsCloseIndex, 'hiding the app icon should be inside tray icon options');
  assert.ok(hideAppIconIndex > trayOptionsIndex, "hiding the app icon should follow tray-only mode and its note");
  // Its explanation expands on enable like tray-only mode's, rather than sitting
  // permanently under the row: nothing else in this nested group carries an
  // always-on description, and one there costs two lines of height.
  const hideAppIconOptionsIndex = presenceGroup.indexOf('id="hideAppIconOptions"');
  assert.ok(hideAppIconOptionsIndex > hideAppIconIndex, 'the app-icon note should belong to its toggle');
  assert.doesNotMatch(presenceGroup, /id="hideAppIconInput"[\s\S]{0,400}?settings-item-desc/);
  // Windows, macOS, and Linux X11/XWayland can hide the Dock/taskbar entry,
  // while native Wayland cannot. The row starts hidden so an unsupported
  // environment never flashes a dead control before appInfo lands.
  assert.match(presenceGroup, /id="hideAppIconRow"[^>]*class="[^"]*hidden"/);
  const app = readRendererFile('app.js');
  assert.match(app, /const supported = typeof state\.appInfo\?\.skipTaskbarSupported === 'boolean'\s*\?\s*state\.appInfo\.skipTaskbarSupported\s*:\s*\(platform === 'win32' \|\| platform === 'darwin'\);/);
  assert.match(app, /const applies = supported && showTrayIcon && !trayMode;/);
  assert.doesNotMatch(
    presenceGroup,
    /id="trayIconOptions"[\s\S]*?<\/div>\s*<label class="checkbox-label"><input id="trayModeInput"/,
    'tray-only mode should not sit beside tray icon options'
  );
});

test('settings mode choices use inline options and compact home limit rows', () => {
  const html = readRendererFile('index.html');
  // Each mode choice is a labelled radiogroup, not a bare cluster of inputs.
  assert.match(html, /<div id="floatingBubbleTriggerRow" class="settings-item">/);
  assert.match(html, /<span id="floatingBubbleTriggerLabel" class="settings-item-title"/);
  assert.match(html, /role="radiogroup" aria-labelledby="floatingBubbleTriggerLabel"/);
  for (const value of ['click', 'hover']) {
    assert.match(html, new RegExp(`<input type="radio" name="floatingBubbleTrigger" value="${value}"`));
  }
  assert.match(html, /<span id="showLimitUsedLabel" class="settings-item-title"/);
  assert.match(html, /role="radiogroup" aria-labelledby="showLimitUsedLabel"/);
  for (const value of ['remaining', 'used']) {
    assert.match(html, new RegExp(`<input type="radio" name="showLimitUsed" value="${value}"`));
  }
  assert.doesNotMatch(html, /id="floatingBubbleTriggerInput"/);
  assert.doesNotMatch(html, /id="showLimitUsedInput"/);

  const app = readRendererFile('app.js');
  assert.match(app, /floatingBubbleTriggerInputs: Array\.from\(document\.querySelectorAll\('input\[name="floatingBubbleTrigger"\]'\)\)/);
  assert.match(app, /showLimitUsedInputs: Array\.from\(document\.querySelectorAll\('input\[name="showLimitUsed"\]'\)\)/);
  assert.match(app, /for \(const input of els\.showLimitUsedInputs \|\| \[\]\)/);
  assert.match(app, /for \(const input of els\.floatingBubbleTriggerInputs \|\| \[\]\)/);

  // Bound every declaration match to the body of the rule it names: an
  // unbounded [\s\S]* happily matches the same property in an unrelated rule
  // further down the file, so the assertion would survive deleting the rule.
  const css = readRendererFile('styles.css');
  assert.match(css, /\.settings-panel \.status-provider-interval\s*\{[^}]*display:\s*flex/);
  assert.match(css, /\.settings-panel \.status-provider-interval :is\(select, \.select-control-trigger\)\s*\{[^}]*width:\s*auto/);
  assert.match(css, /\.settings-panel \.home-limit-account-count-setting > input\[type="number"\]\s*\{[^}]*height:\s*20px[^}]*padding:\s*2px 8px/);
});

test('nested settings lists share one compact rhythm instead of per-list spacing', () => {
  const app = readRendererFile('app.js');
  const css = readRendererFile('styles.css');

  // Every list nested under a view row opts into the shared class. Restyling one
  // of them on its own is how nested rows drifted looser than Home.
  for (const list of ['home-limit-provider-list', 'home-settings-list', 'trend-settings-list', 'status-provider-list']) {
    assert.match(app, new RegExp(`wrap\\.className = 'settings-nested-list ${list}'`));
    assert.doesNotMatch(css, new RegExp(`\\.${list}\\s*\\{`));
  }

  // Rows carry their own height, so the container must not add a gap on top.
  assert.match(css, /\.settings-nested-list[^{}]*\{[^}]*gap: 0 !important/);
  assert.match(css, /\.settings-panel \.settings-nested-list > \.checkbox-label,[^{}]*\{[^}]*min-height:\s*24px/);
  assert.match(css, /\.settings-panel \.settings-nested-list > \.checkbox-label,[^{}]*\{[^}]*margin-top:\s*0/);
  assert.match(css, /\.settings-panel \.settings-nested-list > \.settings-item\s*\{[^}]*padding:\s*2px 0/);
  // The interval pill fills the base row, so it needs a taller one to keep the
  // same ~4px of air between controls that the Home rows have.
  assert.match(css, /\.settings-panel \.settings-nested-list > \.status-provider-interval\s*\{[^}]*min-height:\s*28px/);
});

test('checkbox labels keep semantics without making the whole row a hit target', () => {
  const css = readRendererFile('styles.css');
  assert.match(css, /\.settings-panel \.checkbox-label,\s*\.settings-panel label\.client-checkbox\s*\{[^}]*pointer-events:\s*none/);
  assert.match(css, /\.settings-panel \.checkbox-label > input\[type="checkbox"\],[^{}]*\.settings-panel label\.client-checkbox > input\[type="checkbox"\]\s*\{[^}]*pointer-events:\s*auto/);
  assert.match(css, /\.settings-panel \.client-checkboxes label\.client-checkbox input\[type="checkbox"\]\s*\{[^}]*cursor:\s*pointer/);
});

// The provider row opens its details, while the checkbox remains the only hit
// target that enables or disables the provider.
test('AI Tool Limits provider checkbox keeps an isolated hit target', () => {
  const css = readRendererFile('styles.css');
  assert.doesNotMatch(css, /\.settings-panel \.limit-provider-list label\.client-checkbox\s*\{[^}]*pointer-events:\s*auto/);
  assert.match(css, /\.settings-panel \.checkbox-label,\s*\.settings-panel label\.client-checkbox\s*\{[^}]*pointer-events:\s*none/);
  assert.match(css, /\.settings-panel label\.client-checkbox > input\[type="checkbox"\]\s*\{[^}]*pointer-events:\s*auto/);
});

test('theme code feedback clears when the displayed code changes', () => {
  const app = readRendererFile('app.js');
  const build = functionBody(app, 'buildAppearanceColorControls', 'renderThemePresetChips');
  const clear = functionBody(app, 'clearThemeCodeStatus', 'applyThemeCodeFromInput');
  const invalidate = functionBody(app, 'invalidateThemeCodeFeedback', 'themeCodeFeedbackIsCurrent');
  const apply = functionBody(app, 'applyThemeCodeFromInput', 'copyCurrentThemeCode');
  const paste = functionBody(app, 'pasteAndApplyThemeCode', 'copyCurrentThemeCode');
  const copy = functionBody(app, 'copyCurrentThemeCode', 'previewVendorColor');

  assert.match(build, /themeCodeInput\.value !== code/);
  assert.match(build, /invalidateThemeCodeFeedback\(\)/);
  assert.match(clear, /themeCodeStatus\.textContent = ''/);
  assert.match(clear, /classList\.remove\('success', 'error'\)/);
  assert.match(invalidate, /themeCodeFeedbackGeneration \+= 1/);
  assert.match(app, /themeCodeInput\?\.addEventListener\('input', invalidateThemeCodeFeedback\)/);
  assert.match(apply, /const generation = invalidateThemeCodeFeedback\(\)/);
  assert.match(apply, /themeCodeFeedbackIsCurrent\(generation, parsed\.code\)/);
  assert.match(paste, /const generation = invalidateThemeCodeFeedback\(\)/);
  assert.match(paste, /const code = els\.themeCodeInput\?\.value/);
  assert.equal((paste.match(/themeCodeFeedbackIsCurrent\(generation, code\)/g) || []).length, 2);
  assert.match(paste, /if \(els\.themeCodeInput\) els\.themeCodeInput\.value = trimmed/);
  assert.match(copy, /const generation = invalidateThemeCodeFeedback\(\)/);
  assert.match(copy, /themeCodeFeedbackIsCurrent\(generation, code\)/);
});

test('settings accordions share accessible collapsed-state handling', () => {
  const app = readRendererFile('app.js');
  const setupStart = app.indexOf('function setSettingsAccordionExpanded(');
  const setupEnd = app.indexOf('\nfunction setupSettingsAccordion(', setupStart);
  assert.notEqual(setupStart, -1, 'setSettingsAccordionExpanded function should exist');
  assert.notEqual(setupEnd, -1, 'settings accordion setup calls should follow the helper');
  const setup = app.slice(setupStart, setupEnd);

  assert.match(setup, /toggle\.setAttribute\('aria-expanded', String\(open\)\)/);
  assert.match(setup, /details\.classList\.toggle\('hidden', !open\)/);
  assert.match(setup, /details\.inert = !open/);
  assert.match(setup, /group\.classList\.toggle\('expanded', open\)/);
  assert.match(app, /setupSettingsAccordion\(els\.appUpdateNotes, els\.appUpdateNotesToggle, els\.appUpdateNotesDetails\)/);
  assert.match(app, /setupSettingsAccordion\(els\.advancedSettingsGroup, els\.advancedSettingsToggle, els\.advancedSettingsDetails\)/);
  assert.match(app, /setupSettingsAccordion\(els\.themeAdvancedGroup, els\.themeAdvancedToggle, els\.themeAdvancedDetails, closeAppearanceColorPickerOnCollapse\)/);
  assert.match(app, /setupSettingsAccordion\(els\.themeVendorGroup, els\.themeVendorToggle, els\.themeVendorDetails, closeAppearanceColorPickerOnCollapse\)/);
});

test('Trends collection lives in Collection and preserves the saved view visibility', async () => {
  const app = readRendererFile('app.js');
  const html = readRendererFile('index.html');
  const collection = html.indexOf('settings-subgroup usage-collection-settings settings-page-card');
  const wsl = html.indexOf('id="wslScanRow" class="settings-subgroup settings-wsl-block settings-page-card hidden"');
  const retention = html.indexOf('settings-subgroup session-archive-settings settings-page-card');
  const exports = html.indexOf('settings-subgroup settings-export-block');
  assert.ok(collection >= 0 && collection < wsl && wsl < retention && retention < exports);
  const card = html.slice(collection, wsl);
  assert.deepEqual(Array.from(card.matchAll(/id="(collectionCadenceInput|trendCollectionInput|trendIntervalSelect|fullUsageScanButton)"/g), (match) => match[1]), [
    'collectionCadenceInput', 'trendCollectionInput', 'trendIntervalSelect', 'fullUsageScanButton'
  ]);
  assert.match(html.slice(wsl, retention), /id="wslScanInput"[\s\S]*id="wslPanel"/);
  assert.match(html.slice(retention, exports), /id="sessionUsageArchiveInput"[\s\S]*id="clearSessionUsageArchiveButton"/);
  assert.match(card, /data-reset-setting="historyIntervalMs"/);
  assert.match(functionBody(app, 'openTrendCollectionSettings', 'resetSettingsListSearch'), /setSettingsSectionExpanded\('tools', true\)/);

  const listeners = {};
  const control = (name, properties) => ({ ...properties, addEventListener: (event, listener) => { listeners[name] = listener; } });
  const saves = [];
  const state = { trendsActivating: false };
  const els = {
    trendCollectionInput: control('collection', { checked: false }),
    trendIntervalSelect: control('interval', { value: '1800000' })
  };
  const start = app.indexOf("els.trendCollectionInput?.addEventListener('change'");
  const end = app.indexOf("document.getElementById('fullUsageScanButton')", start);
  vm.runInNewContext(app.slice(start, end), {
    els, state, saveSettings: async (patch) => saves.push({ ...patch }), renderHomeIfVisible() {}
  });
  await listeners.collection();
  els.trendCollectionInput.checked = true;
  await listeners.collection();
  listeners.interval();
  assert.deepEqual(saves, [{ historyEnabled: false }, { historyEnabled: true }, { historyIntervalMs: 1800000 }]);
});

test('session archive retention has its own setting separate from Trends', () => {
  const app = readRendererFile('app.js');
  const html = readRendererFile('index.html');
  const css = readRendererFile('styles.css');
  const main = readRendererFile('../main.js');
  const agent = readRendererFile('../../agent/agent.js');
  const preload = readRendererFile('../preload.js');
  assert.match(html, /settings-subgroup session-archive-settings/);
  assert.match(html, /id="sessionUsageArchiveInput"/);
  assert.match(html, /id="sessionUsageArchiveStatus"/);
  assert.match(html, /id="clearSessionUsageArchiveButton" class="session-archive-clear"/);
  assert.match(app, /sessionUsageArchiveEnabled:\s*els\.sessionUsageArchiveInput\.checked/);
  assert.doesNotMatch(app, /sessionUsageArchiveCount/);
  assert.match(app, /window\.tokenMonitor\.getArchivedSessionCount\(\)/);
  assert.match(app, /sessionUsageArchiveEnabled === false[\s\S]{0,160}sessionArchivePaused/);
  assert.match(css, /\.session-archive-clear\s*\{[\s\S]*?width:\s*auto;[\s\S]*?font-size:\s*0\.625rem;/);
  assert.equal(desktopSettings().sessionUsageArchiveEnabled, true);
  assert.equal(desktopSettings({ TOKEN_MONITOR_SESSION_USAGE_ARCHIVE_ENABLED: '0' }).sessionUsageArchiveEnabled, false);
  assert.doesNotMatch(main, /sessionUsageArchiveCount:/);
  assert.match(main, /settings\?\.sessionUsageArchiveEnabled === false/);
  assert.match(main, /ipcMain\.handle\('sessionUsageArchive:clear'/);
  assert.match(agent, /TOKEN_MONITOR_SESSION_USAGE_ARCHIVE_ENABLED \?\? preferences\.sessionArchive,\s*true\)/);
  assert.match(preload, /clearSessionUsageArchive/);
  assert.doesNotMatch(app, /historyEnabled[\s\S]{0,120}sessionUsageArchiveEnabled|sessionUsageArchiveEnabled[\s\S]{0,120}historyEnabled/);
});

test('view visibility changes do not toggle trend history collection', () => {
  const app = readRendererFile('app.js');
  const body = functionBody(app, 'onViewVisibilityToggle', 'onProjectVisibilityToggle');
  const mainToggle = functionBody(app, 'onMainViewVisibilityToggle', 'selectMainSettingsView');
  assert.match(mainToggle, /return onViewVisibilityToggle\(id\)/);
  assert.doesNotMatch(mainToggle, /trends|historyEnabled/);
  assert.match(body, /saveSettings\(\{\s*hiddenViews:/);
  assert.doesNotMatch(body, /historyEnabled/);
});

test('settings saves preserve the settings panel scroll position during rerender', () => {
  const app = readRendererFile('app.js');
  const saveBody = functionBody(app, 'saveSettings', 'updateTitleFit');
  assert.match(app, /function preserveSettingsPanelScroll\(callback\)/);
  assert.match(saveBody, /preserveSettingsPanelScroll\(syncSettingsForm\)/);
  assert.doesNotMatch(saveBody, /\bsyncSettingsForm\(\);/);
});

test('general section owns app-level preferences before startup and updates', () => {
  const html = readRendererFile('index.html');
  const generalSection = html.slice(
    html.indexOf('<div id="generalSettingsDetails"'),
    html.indexOf('<div class="settings-group settings-collapsible-group settings-main-group"')
  );
  assert.match(generalSection, /settings-general-preferences/);
  assert.ok(generalSection.indexOf('id="languageInput"') < generalSection.indexOf('id="startupGroup"'));
  assert.ok(generalSection.indexOf('id="startupGroup"') < generalSection.indexOf('settings.appUpdate.title'));
  assert.match(generalSection, /id="languageInput"/);
  assert.doesNotMatch(generalSection, /settings\.language\.title/);
  assert.doesNotMatch(generalSection, /id="currencyInput"/);
});

test('sync section icon uses a local sync asset instead of a hand-drawn refresh arrow', () => {
  const html = readRendererFile('index.html');
  const css = readRendererFile('styles.css');
  const icon = html.match(/<span class="settings-section-icon settings-section-icon-sync" aria-hidden="true"><\/span>/)?.[0] || '';
  assert.notEqual(icon, '', 'sync icon should be a local masked icon span');
  assert.match(cssRule(css, '.settings-section-icon-sync'), /icons\/settings\/sync\.svg/);
  assert.doesNotMatch(html, /<svg class="settings-section-icon settings-section-icon-sync"/);
  assert.doesNotMatch(css, /\.settings-section-icon-sync::(?:before|after)/);
  assert.doesNotMatch(cssRule(css, '.settings-section-icon-sync'), /rotate/);
});

test('startup setting stays visible when login items are unsupported', () => {
  const html = readRendererFile('index.html');
  const startupGroup = html.match(/<div id="startupGroup"[\s\S]*?id="startupNote"[\s\S]*?<\/div>/)?.[0] || '';
  assert.match(startupGroup, /id="startAtLoginInput"/);

  const app = readRendererFile('app.js');
  const syncBody = functionBody(app, 'syncSettingsForm', 'enabledClientSet');
  assert.doesNotMatch(syncBody, /startupGroup\?\.[\s\S]*classList\.toggle\(['"]hidden['"]/);
  assert.match(syncBody, /startAtLoginInput[\s\S]*\.disabled\s*=\s*!state\.appInfo\?\.loginItemSupported/);

});

test('expanded settings sections keep content full width', () => {
  const css = readRendererFile('styles.css');
  const detailsRule = cssRule(css, '.settings-section-details');
  const innerRule = cssRule(css, '.settings-section-details-inner');
  const firstChildRule = cssRule(css, '.settings-section-details-inner > :first-child');
  const lastChildRule = cssRule(css, '.settings-section-details-inner > :last-child');
  assert.match(innerRule, /padding:\s*2px 11px 0/);
  assert.match(firstChildRule, /padding-top:\s*2px/);
  assert.match(lastChildRule, /padding-bottom:\s*10px/);
  assert.doesNotMatch(detailsRule, /padding:\s*[^;]*\s24px\b/);
  assert.doesNotMatch(innerRule, /padding:\s*[^;]*\s24px\b/);
});

test('renderer applies the first visible view on cold startup only', () => {
  const app = readRendererFile('app.js');
  const body = functionBody(app, 'applyInitialBreakdownPreference', 'syncSettingsForm');
  assert.match(body, /initialBreakdownPreferenceApplied/);
  assert.match(body, /preferFirst:\s*true/);
  assert.match(body, /preferredViewId/);

  const syncBody = functionBody(app, 'syncSettingsForm', 'enabledClientSet');
  assert.match(syncBody, /applyInitialBreakdownPreference\(\)/);
});

test('the session context gauge has its own setting, separate from AI Tool Limits', () => {
  const app = readRendererFile('app.js');
  // The gauge is a session working budget, not a provider quota, so it must not
  // ride on the limits preference — and its default is `used`, matching the
  // readouts the clients themselves show.
  assert.equal(desktopSettings().sessionContextMetric, 'used');
  assert.equal(readViewPreferences({ sessionContextMetric: 'remaining' }, desktopSettings()).preferences.sessionContextMetric, 'remaining');
  assert.equal(normalizeViewPatch({ sessionContextMetric: 'invalid' }, desktopSettings()).sessionContextMetric, 'used');
  assert.match(app, /state\.settings\?\.sessionContextMetric !== 'remaining'/);
  // The gauge's own decision must not consult the limits preference. Both keys
  // legitimately share renderContext, so assert on the branch that reads it.
  const gaugeBody = functionBody(app, 'updateRowContext', 'updateRowLive');
  assert.doesNotMatch(gaugeBody, /showLimitUsed/);
  assert.match(gaugeBody, /sessionContextMetric/);
  // Sessions owns its Main-screen settings, following the project/trends pattern.
  assert.match(app, /session: renderSessionSettingsList/);
  assert.match(app, /name = 'sessionContextMetric'/);
  // The row must be a plain .settings-item inside the nested list.
  const sessionList = functionBody(app, 'renderSessionSettingsList', 'renderServiceProviderList');
  assert.match(sessionList, /row\.className = 'settings-item'/);
  // The preference has to invalidate the painted rows, the way showLimitUsed does.
  assert.match(app, /sessionContextMetric: state\.settings\?\.sessionContextMetric === 'remaining' \? 'remaining' : 'used'/);
});


test('health reconciliation preserves control ownership when edition rows shift', () => {
  const app = readRendererFile('app.js');
  const context = vm.createContext({ Node: { ELEMENT_NODE: 1 } });
  vm.runInContext(functionBody(app, 'sameRenderedNode', 'patchRenderedNode'), context);
  const node = (id, tagName = 'INPUT') => ({ nodeType: 1, id, tagName, className: '', dataset: {} });
  const same = (current, next) => context.sameRenderedNode(current, next);
  for (const prefix of ['toolTrackEnabled-', 'qoderEditionVisibility-', 'qoderEditionPin-']) {
    const tag = prefix === 'toolTrackEnabled-' ? 'INPUT' : 'BUTTON';
    assert.equal(same(node(prefix + 'qoder', tag), node(prefix + 'qodercn', tag)), false);
    assert.equal(same(node(prefix + 'qodercn', tag), node(prefix + 'qoder', tag)), false);
    assert.equal(same(node(prefix + 'qodercn', tag), node(prefix + 'qodercn', tag)), true);
  }
  assert.equal(same(node(''), node('')), true);
  assert.equal(same({ ...node('rescan'), dataset: { healthAction: 'rescan' } },
    { ...node('rescan'), dataset: { healthAction: 'reveal' } }), false);
});


test('client keyboard moves keep pinned groups inside the pinned block', () => {
  const app = readRendererFile('app.js');
  const saves = [];
  const state = { settings: { pinnedClients: 'codex,claude', clientDisplayOrder: '' } };
  let tracked = new Set(['codex', 'claude', 'qoder']);
  const context = vm.createContext({
    state, KNOWN_CLIENTS: ['codex','claude','qoder','qodercn'].map(id => ({ id })),
    settingsListFilterApi: require('../../src/electron/renderer/settingsListFilter'),
    clientRowTracked: id => tracked.has(id),
    clientDisplayPreferencesApi: require('../../src/electron/renderer/clientDisplayPreferences'),
    qoderDisplayApi: require('../../src/electron/renderer/qoderDisplay'),
    pinnedClientSet: () => new Set(state.settings.pinnedClients.split(',')),
    saveSettings: patch => { saves.push(JSON.parse(JSON.stringify(patch))); }
  });
  vm.runInContext(functionBody(app, 'onPreferenceOrderKeydown', 'resetClientDisplayOrder').replace(/async\s*$/, ''), context);
  const move = (id, key) => context.onPreferenceOrderKeydown({ key, preventDefault() {} }, 'client', id);
  move('codex', 'End');
  assert.deepEqual(saves.pop(), { pinnedClients: 'claude,codex' });
  move('claude', 'ArrowDown');
  assert.equal(saves.length, 0);
  state.settings.pinnedClients = 'qodercn,codex,claude';
  move('qoder', 'End');
  assert.deepEqual(saves.pop(), { pinnedClients: 'codex,claude,qodercn' });
  state.settings.clientDisplayOrder = 'codex,claude,qoder,qodercn';
  move('codex', 'End');
  assert.deepEqual(saves.pop(), { clientDisplayOrder: 'claude,qoder,qodercn,codex', pinnedClients: '' });
  // Untracked tools sit in their own group: keys skip them, they keep their
  // slot, and their own rows cannot be moved.
  tracked = new Set(['codex', 'qoder']);
  move('codex', 'ArrowDown');
  assert.deepEqual(saves.pop(), { clientDisplayOrder: 'qoder,qodercn,claude,codex', pinnedClients: '' });
  move('claude', 'ArrowUp');
  assert.equal(saves.length, 0);
});
