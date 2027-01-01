'use strict';
// Execute the main composition pipeline and native Home renderer.
// The DOM double records disconnections/focus loss, not browser scroll layout.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');
const espree = require('espree');
const { Element } = require('../helpers/notchPanel');
const { create } = require('../../src/electron/renderer/pluginContent');
const placements = require('../../src/shared/plugins/placements');
const source = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/app.js'), 'utf8');
const ast = espree.parse(source, { ecmaVersion: 'latest' });
function extract(name) {
  const node = ast.body.find(n => n.type === 'FunctionDeclaration' && n.id.name === name);
  assert.ok(node, name); return source.slice(node.start, node.end);
}
const settingsClick = ast.body.find(node => {
  const call = node.expression;
  return call?.callee?.object?.property?.name === 'settingsButton'
    && call.callee.property?.name === 'addEventListener' && call.arguments[0]?.value === 'click';
});
assert.ok(settingsClick, 'settings button handler');

function fixture(t, mode = 'replace', selector = '.home-module-tool > .home-module-body', standaloneRefs = []) {
  const instances = new Map(), trace = [], mutations = [];
  const standalone = new Map();
  let input, container, mounts = 0, disposals = 0, ready = true, latest;
  const disconnected = node => {
    if (input?.isConnected && node.contains(input)) mutations.push('author-disconnect');
    if (document.activeElement && node.contains(document.activeElement)) document.activeElement = null;
  };
  const document = { createElement(tag) {
    const node = new Element(tag, document);
    node.nodeType = 1; node.localName = tag; node.namespaceURI = 'html';
    node.attributes[Symbol.iterator] = function* () {
      yield { name: 'class', value: node.className };
      for (const [name, value] of Object.entries(this)) yield { name, value };
    };
    let textNode;

    node.remove = () => {
      disconnected(node);
      Element.prototype.remove.call(node);
    };
    node.replaceChildren = (...children) => {
      for (const child of [...node.children]) child.remove();
      node.append(...children);
    };
    node.prepend = (...children) => {
      for (const child of children.reverse()) node.insertBefore(child, node.children[0] || null);
    };
    node.insertBefore = (child, next) => {
      if (child === next) return;
      if (child.parentNode) child.remove();
      const index = next ? node.children.indexOf(next) : node.children.length;
      assert.ok(index >= 0); child.parent = node; node.children.splice(index, 0, child);
    };
    node.moveBefore = (child, next) => {
      // A state-preserving move, as supported by the target Chromium.
      if (child === next) return;
      child.parent.children.splice(child.parent.children.indexOf(child), 1);
      const index = next ? node.children.indexOf(next) : node.children.length;
      child.parent = node; node.children.splice(index, 0, child);
    };
    Object.defineProperties(node, {
      childNodes: { get: () => {
        if (!node.value) return node.children;
        textNode ||= { nodeType: 3, childNodes: [], get nodeValue() { return node.value; }, set nodeValue(value) { node.value = value; } };
        return [textNode, ...node.children];
      } },
      isConnected: { get: () => document.body?.contains(node) || false },
      nextSibling: { get: () => node.parent?.children[node.parent.children.indexOf(node) + 1] }
    });
    return node;
  } };
  document.body = document.createElement('body');
  const home = document.createElement('main'); document.body.append(home);
  const roots = Object.fromEntries(['breakdown', 'limitsPanel', 'sessionDetail', 'trendsPanel',
    'subscriptionsPanel', 'serviceStatusPanel', 'viewSwitcher'].map(name => [name, document.createElement('section')]));
  document.body.append(...Object.values(roots));
  const originalQuery = home.querySelectorAll.bind(home);
  home.querySelectorAll = selector => selector === '.home-module-tool > .home-module-body'
    ? originalQuery('.home-module-tool').map(module => module.querySelector('.home-module-body'))
    : originalQuery(selector);
  const descriptor = { ref: 'fixture/cards', revision: 'one', targets: ['main.home.content'], selector, mode };
  const catalog = { id: 'fixture', status: 'active', views: mode === 'native' ? [] : [descriptor] };
  const composition = create({ document, getViews: () => activeViews(), selection: () => descriptor.ref,
    host: {
      mount(node, _descriptor, context) {
        container = node; latest = context;
        if (!instances.has(node)) {
          input = document.createElement('input'); input.value = 'draft'; node.append(input);
          instances.set(node, input); mounts++;
        }
        trace.push({ connected: node.isConnected, focused: document.activeElement === input });
        if (ready !== null) context.onMountStatus(ready);
      },
      unmount(node) { instances.delete(node); disposals++; }
    }
  });
  t.after(() => composition.dispose());
  const state = { stats: { periods: { today: { totalTokens: 100, clients: { codex: 100 } },
    month: { totalTokens: 200, clients: { codex: 200 } } } }, period: 'today', settings: {},
    breakdown: 'home', floatingBubble: { collapsed: false }, pluginCatalog: { plugins: [catalog] } };
  // Use the renderer's catalog filter so the eligibility cases exercise its actual policy.
  const assignment = ast.body.find(node => node.expression?.left?.name === 'pluginContent');
  const getViews = assignment.expression.right.consequent.arguments[0].properties.find(node => node.key.name === 'getViews').value;
  const activeViews = vm.runInNewContext(source.slice(getViews.start, getViews.end), { state });
  let context, modules = ['tool', 'model', 'trends'];
  let nativeRenders = 0;
  const shell = document.createElement('div');
  const settingsPanel = document.createElement('section');
  const settingsButton = document.createElement('button');
  settingsPanel.classList.add('hidden');
  const navigations = [];
  context = vm.createContext({ document, state, els: { ...roots, homePanel: home, recapCard: document.createElement('div'), shell, settingsPanel, settingsButton },
    pluginContent: composition, mainPluginContentRestoreBreakdown: null,
    pluginViewHost: { refreshContext() {}, mount(node, ref) {
      const control = document.createElement('input'); control.value = ref + ' draft'; node.append(control);
      standalone.set(ref, { node, control });
    } }, homeSessionRenderPending: false,
    sessionTooltipShouldHoldRender: () => false, hideHomeActivityTooltip() {}, hideHomeTrendTooltip() {}, updateHomeActivity() {}, homeLimitMotion: { capture() {}, animate() {} },
    rendererDom: require('../../src/electron/renderer/domReconcile').create({ nodesFor: node => composition.nodesFor(node) }),
    homeModuleIds: () => modules, loadHomeHistory() {}, HOME_PERIOD_MODULE_TITLES: {}, HOME_USAGE_MODULE_TITLES: {},
    homeModulePreferencesApi: { homeModuleCount: () => 5, isPluginModuleId: placements.isHomeToken },
    pluginPlacementsApi: placements,
    homeModuleOptions: () => standaloneRefs.map(ref => ({ id: placements.homeToken(ref), label: ref, pluginName: ref.split('/')[0] })),
    homeToolSourceRows: p => Object.entries(p.clients).map(([key, value]) => ({ key, name: key, value })),
    homeOverviewApi: { homeToolRows: rows => rows.map(row => ({ ...row, share: 1 })) },
    applyHomeListMark() {}, iconKindFor: () => 'dot', formatCompact: String, formatPercent: String,
    t: key => key, VIEW_ICON_CLASSES: {}, renderBreakdownChange: id => navigations.push(id),
    renderHomeModelModule() { return context.homeModuleShell('model', 'Models', 'model').module; },
    renderHomeTrendsModule() {
      const { module, body } = context.homeModuleShell('trends', 'Trends', 'trends');
      const scroller = document.createElement('div'); scroller.className = 'home-activity-scroll';
      Object.defineProperties(scroller, {
        scrollWidth: { get() { trace.push({ geometry: true, connected: container?.isConnected }); return 500; } },
        clientWidth: { get: () => 300 }
      });
      body.append(scroller); return module;
    },
    renderAppContent() {
      nativeRenders++;
      context.renderNavigationPluginContent();
      if (state.breakdown === 'home') context.renderHome();
    },
    setViewSwitcherOpen(open) { state.viewSwitcherOpen = open; },
    visibleStatsSurface: () => 'main', openViewFromTray() {},
    isSettingsPanelOpen: () => !settingsPanel.classList.contains('hidden'),
    closeHubPairingQr() {},
    isRendererWindowHidden: () => false, requestAnimationFrame() {},
    syncPluginLimitsDemand() {}, resetMainViewSettings() {}, mountSettings() {}, syncSettingsForm() {},
    resetSettingsListSearch() {}, stopWindowShortcutRecording() {}, ensureServiceStatusTicker() {},
    syncContentForm: null, syncModeSelect: null, displaySettings: null, appearanceColorPicker: { close() {} }
  });
  vm.runInContext(['homeModuleShell', 'homeNearBlackColor', 'homeVendorColorsEnabled', 'homeVendorRevealColor', 'homeListMarkColor', 'homeSplitRow',
    'renderHomeToolModule', 'renderHomePluginModule', 'renderHome', 'render', 'isMainPluginContentVisible',
    'renderMainPluginContent', 'renderNavigationPluginContent'].map(extract).join('\n'), context);
  vm.runInContext(source.slice(settingsClick.start, settingsClick.end), context);
  return { render: () => context.render(), toggleSettings: () => settingsButton.fire('click', { detail: 0 }),
    home, roots, state, catalog, document, trace, mutations, navigations, standalone,
    get input() { return input; }, get container() { return container; }, get mounts() { return mounts; },
    get disposals() { return disposals; }, get nativeRenders() { return nativeRenders; }, get latest() { return latest; },
    set ready(value) { ready = value; }, set views(value) { catalog.views = value; },
    set modules(value) { modules = value; }
  };
}

for (const selector of ['.home-module-tool > .home-module-body', '.home-module-tool'])
  for (const mode of ['replace', 'append', 'decorate']) test(`Home ${mode} at ${selector} stays connected/focused across numeric pushes and module reorder`, t => {
  const f = fixture(t, mode, selector); f.render();
  const shell = f.home.querySelector('.home-module-tool'), body = shell.querySelector('.home-module-body');
  const native = selector === '.home-module-tool' ? shell : body;
  const control = f.input; control.focus(); f.trace.length = 0;
  for (let value = 101; value <= 105; value++) {
    f.state.stats.periods.today.totalTokens = f.state.stats.periods.today.clients.codex = value;
    if (value === 103) f.modules = ['model', 'tool', 'trends'];
    f.render();
    assert.ok(f.home.querySelector('.home-module-tool') === shell, 'native shell identity retained');
    assert.ok(shell.querySelector('.home-module-body') === body, 'native body identity retained');
    assert.equal(f.input, control); assert.equal(f.document.activeElement, control);
    assert.equal(control.value, 'draft'); assert.match(body.textContent, new RegExp(String(value)));
  }
  assert.equal(f.mounts, 1); assert.equal(f.disposals, 0);
  assert.deepEqual(f.mutations, []);
  assert.ok(f.trace.every(row => row.connected), 'connected before both geometry reads and author updates');
  assert.equal(shell.listeners.click.length, 1);
  shell.fire('click', { target: shell }); assert.deepEqual(f.navigations, ['tool']);
  assert.equal(native.hidden === true, mode === 'replace');
});

test('a broad content selector cannot make a new standalone plugin reuse another plugin shell', t => {
  const refs = ['fixture-a/panel', 'fixture-b/panel'];
  const f = fixture(t, 'append', '.home-module', refs);
  f.modules = [placements.homeToken(refs[0])]; f.render();
  const firstShell = f.home.querySelector('.home-module-plugin');
  const firstView = f.standalone.get(refs[0]); firstView.control.focus();
  f.modules = refs.map(placements.homeToken); f.render();
  assert.equal(f.home.querySelectorAll('.home-module-plugin').length, 2);
  assert.equal(firstShell.dataset.pluginRef, refs[0], 'existing plugin ref must not be overwritten');
  assert.ok(firstView.node.isConnected, 'the original author mount remains attached');
  assert.equal(firstView.control.value, refs[0] + ' draft');
  assert.equal(f.document.activeElement, firstView.control);
  const secondView = f.standalone.get(refs[1]);
  assert.ok(secondView.node.isConnected); assert.notEqual(secondView.node, firstView.node);
  f.render();
  assert.equal(f.standalone.get(refs[0]), firstView, 'each existing view follows ref-keyed retention');
  assert.equal(f.standalone.get(refs[1]), secondView);
});

for (const mode of ['append', 'decorate', 'replace']) test(`Home multi-anchor ${mode} drafts follow their native modules through reorder/removal`, t => {
  const f = fixture(t, mode, '.home-module'); f.modules = ['tool', 'model']; f.render();
  const tool = f.home.querySelector('.home-module-tool'), model = f.home.querySelector('.home-module-model');
  const toolOutlet = tool.nextSibling, modelOutlet = model.nextSibling;
  const toolInput = toolOutlet.children[0], modelInput = modelOutlet.children[0];
  toolInput.value = 'Tools draft A'; modelInput.value = 'Models draft B'; toolInput.focus();
  for (const order of [['model', 'tool'], ['tool', 'model'], ['model', 'tool']]) {
    f.modules = order; f.render();
    assert.ok(f.home.querySelector('.home-module-tool') === tool);
    assert.ok(f.home.querySelector('.home-module-model') === model);
    assert.ok(tool.nextSibling === toolOutlet, 'Tools retains its own author controls');
    assert.ok(model.nextSibling === modelOutlet, 'Models retains its own author controls');
    assert.equal(toolInput.value, 'Tools draft A'); assert.equal(modelInput.value, 'Models draft B');
    assert.equal(f.document.activeElement, toolInput);
  }
  f.modules = ['tool']; f.render();
  assert.ok(tool.nextSibling === toolOutlet); assert.equal(toolInput.value, 'Tools draft A');
  assert.equal(f.mounts, 2); assert.equal(f.disposals, 1);
  assert.equal(modelOutlet.isConnected, false); assert.equal(f.document.activeElement, toolInput);
  f.views = []; f.render();
  assert.equal(f.disposals, 2); assert.equal(tool.hidden, undefined, 'deselection restores native Tools');
});

test('period/source changes reach retained controls; deselection reveals current native rows', t => {
  const f = fixture(t); f.render();
  const native = f.home.querySelector('.home-module-body');
  f.state.period = 'month'; f.state.settings.hubMode = 'hub'; f.render();
  assert.equal(f.latest.period, 'month'); assert.equal(f.latest.source, 'hub');
  assert.match(native.textContent, /200/);
  f.views = []; f.render();
  assert.equal(native.hidden, undefined); assert.equal(f.disposals, 1);
  assert.equal(f.home.querySelector('.plugin-content'), null);
  assert.match(f.home.textContent, /200/);
});

test('failed replacement update restores the refreshed native fallback', t => {
  const f = fixture(t); f.render(); f.ready = false;
  f.state.stats.periods.today.clients.codex = 123; f.render();
  const native = f.home.querySelector('.home-module-body');
  assert.match(native.textContent, /123/); assert.equal(native.hidden, undefined);
});

test('pending replacement update retains its shell and ignores stale completions', t => {
  const f = fixture(t); f.ready = null; f.render();
  const first = f.latest.onMountStatus, shell = f.home.querySelector('.home-module-tool');
  f.render(); const native = shell.querySelector('.home-module-body');
  assert.ok(f.home.querySelector('.home-module-tool') === shell, 'pending mount keeps its shell');
  first(true); assert.equal(native.hidden, undefined);
  f.latest.onMountStatus(true); assert.equal(native.hidden, true);
});

test('removing a Home module disposes its outlet; native-only rendering is unchanged', t => {
  const f = fixture(t); f.render(); f.modules = ['model', 'trends']; f.render();
  assert.equal(f.home.querySelector('.home-module-tool'), null); assert.equal(f.disposals, 1);
  const n = fixture(t, 'native'); n.render();
  assert.match(n.home.querySelector('.home-module-tool').textContent, /codex100100/);
  n.state.stats.periods.today.clients.codex = 101; n.render();
  assert.match(n.home.querySelector('.home-module-tool').textContent, /codex101100/);
  assert.equal(n.home.querySelector('.plugin-content'), null); assert.equal(n.mounts, 0);
});

test('Home session clock repaint never replaces a retained shell with itself', () => {
  let callback, replacements = 0;
  const current = { querySelector() { return null; }, replaceWith() { replacements++; } };
  const context = vm.createContext({ state: { stats: {}, settings: {}, breakdown: 'home' },
    document: { activeElement: null }, els: { homePanel: { querySelector: () => current } },
    visibleStatsSurface: () => 'main', homeModulePreferencesApi: { homeModuleCount: () => 5 },
    sessionPresentationOptions: () => ({}), renderHomeSessionModule: () => current,
    rendererDom: { reconcile(previous, next) { assert.equal(previous, current); assert.equal(next, current); return previous; } },
    window: { TokenMonitorEdgeDockPresentation: { recentSessionRows: () => [{}],
      nextRunningExpiryAt: () => 0, sessionMembers: rows => rows } },
    setTimeout(fn) { callback = fn; return 1; }, clearTimeout() {}
  });
  vm.runInContext(['stopHomeSessionRepaint', 'scheduleHomeSessionRepaint'].map(extract).join('\n'), context);
  context.scheduleHomeSessionRepaint(); callback();
  assert.equal(replacements, 0);
});

test('native Home rows and their focused names survive consecutive usage pushes', t => {
  const f = fixture(t, 'native'); f.render();
  const module = f.home.querySelector('.home-module-tool');
  const row = module.querySelector('.home-tool-row');
  const name = row.querySelector('.home-list-name'); name.focus();
  for (const tokens of [101, 102]) {
    f.state.stats.periods.today.clients.codex = tokens; f.render();
    assert.equal(f.home.querySelector('.home-module-tool'), module);
    assert.equal(module.querySelector('.home-tool-row'), row);
    assert.equal(row.querySelector('.home-list-name'), name);
    assert.equal(f.document.activeElement, name);
    assert.match(row.textContent, new RegExp(String(tokens)));
  }
});

test('closing Settings restores Home content against the latest native render', t => {
  const f = fixture(t, 'decorate');
  f.render();
  const native = f.home.querySelector('.home-module-tool');
  f.toggleSettings();
  f.state.stats = { periods: { today: { totalTokens: 175, clients: { codex: 175 } } } };
  f.render();
  assert.equal(f.disposals, 1);
  assert.equal(f.container.isConnected, false);
  native.focus();
  f.home.scrollTop = 80;
  const renders = f.nativeRenders;

  f.toggleSettings();
  assert.equal(f.container.isConnected, true);
  assert.equal(f.mounts, 2);
  assert.equal(f.latest.stats, f.state.stats);
  assert.equal(f.latest.native, native.querySelector('.home-module-body'));
  assert.equal(f.nativeRenders, renders);
  assert.equal(f.home.scrollTop, 80);
  assert.equal(f.document.activeElement, native);
  native.fire('click');
  assert.deepEqual(f.navigations, ['tool']);

  f.render();
  assert.equal(f.mounts, 2);
});

test('closing Settings without a Home redraw retains the existing extension', t => {
  const f = fixture(t, 'decorate');
  f.render();
  const container = f.container;
  f.toggleSettings();
  f.toggleSettings();
  assert.equal(f.container, container);
  assert.equal(f.mounts, 1);
  assert.equal(f.disposals, 0);
  assert.equal(f.nativeRenders, 1);
});

for (const reason of ['no extensions', 'disabled', 'untrusted', 'uninstalled', 'another view']) {
  test(`closing Settings does not restore Home content with ${reason}`, t => {
    const f = fixture(t, reason === 'no extensions' ? 'native' : 'decorate');
    f.render();
    f.toggleSettings();
    f.render();
    if (reason === 'disabled' || reason === 'untrusted') f.catalog.status = reason;
    if (reason === 'uninstalled') f.state.pluginCatalog.plugins = [];
    if (reason === 'another view') f.state.breakdown = 'model';
    const renders = f.nativeRenders;
    const latest = f.latest;
    f.toggleSettings();
    assert.equal(f.mounts, reason === 'no extensions' ? 0 : 1);
    assert.equal(f.latest, latest);
    assert.equal(f.nativeRenders, renders);
  });
}

function extension(id, target, selector) {
  return { ref: `fixture/${id}`, revision: 'one', targets: [`main.${target}.content`], mode: 'append', selector };
}

for (const [view, root, detail] of [
  ['model', 'breakdown'], ['tool', 'breakdown'], ['device', 'breakdown'], ['project', 'breakdown'],
  ['session', 'breakdown'], ['session', 'sessionDetail', { kind: 'session' }], ['limits', 'limitsPanel'],
  ['trends', 'trendsPanel'], ['subscriptions', 'subscriptionsPanel'], ['status', 'serviceStatusPanel']
]) test(`closing Settings restores ${view}${detail ? ' detail' : ''} content on the existing native root`, t => {
  const f = fixture(t, 'native');
  f.state.breakdown = view;
  f.state.openSession = detail;
  f.views = [extension('page', view)];
  f.render();
  assert.equal(f.latest.native, f.roots[root]);
  f.toggleSettings();
  for (const totalTokens of [125, 175]) {
    f.state.stats = { periods: { today: { totalTokens } } };
    f.render();
  }
  assert.equal(f.disposals, 1);
  assert.equal(f.container.isConnected, false);
  const renders = f.nativeRenders;
  const native = f.roots[root];
  native.scrollTop = 80;
  native.focus();
  f.toggleSettings();
  assert.equal(f.mounts, 2);
  assert.equal(f.latest.native, native);
  assert.equal(f.latest.stats, f.state.stats);
  assert.equal(f.latest.session, detail);
  assert.equal(f.nativeRenders, renders);
  assert.equal(native.scrollTop, 80);
  assert.equal(f.document.activeElement, native);
  f.render();
  assert.equal(f.mounts, 2);
});

for (const view of ['home', 'model', 'plugin:fixture/page']) {
  test(`navigation content returns on ${view} without disturbing the switcher`, t => {
    const f = fixture(t, 'native');
    f.state.breakdown = view;
    f.views = [extension('nav', 'navigation', '.view-switcher-label')];
    const label = f.document.createElement('button');
    label.className = 'view-switcher-label';
    f.roots.viewSwitcher.append(label);
    f.render();
    const original = f.container;
    f.toggleSettings();
    f.toggleSettings();
    assert.equal(f.container, original);
    assert.equal(f.mounts, 1);
    assert.equal(f.disposals, 0);
    assert.equal(f.nativeRenders, 1);

    f.toggleSettings();
    f.render();
    assert.equal(original.isConnected, false);
    label.focus();
    f.state.viewSwitcherOpen = true;
    f.toggleSettings();
    assert.equal(f.mounts, 2);
    assert.equal(f.disposals, 1);
    assert.equal(f.nativeRenders, 2);
    assert.equal(f.latest.native, label);
    assert.equal(f.container.isConnected, true);
    assert.equal(f.document.activeElement, label);
    assert.equal(f.state.viewSwitcherOpen, true);
  });
}

test('a view change under Settings only restores the rendered destination and navigation', t => {
  const f = fixture(t, 'native');
  f.views = [extension('home', 'home'), extension('models', 'model'), extension('nav', 'navigation')];
  f.render();
  f.toggleSettings();
  f.state.breakdown = 'model';
  f.render();
  assert.equal(f.disposals, 2);
  f.toggleSettings();
  assert.equal(f.mounts, 4);
  assert.deepEqual(f.document.body.querySelectorAll('.plugin-content').map(node => node.dataset.pluginTarget).sort(),
    ['main.model.content', 'main.navigation.content']);
  assert.equal(f.nativeRenders, 2);
});

test('a view selected before its native redraw does not compose against the previous page', t => {
  const f = fixture(t, 'native');
  f.state.breakdown = 'model';
  f.views = [extension('models', 'model'), extension('tools', 'tool'), extension('nav', 'navigation')];
  f.render();
  f.toggleSettings();
  f.render();
  f.state.breakdown = 'tool';
  f.toggleSettings();
  assert.equal(f.mounts, 3, 'only navigation restores immediately');
  f.render();
  assert.equal(f.mounts, 4, 'the destination composes after its native redraw');
  assert.equal(f.latest.target, 'main.tool.content');
});
