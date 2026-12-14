'use strict';
// Actual Dashboard renderer, preload, scheme, trust and placement IPC with local fixture data.
const { app, BrowserWindow, ipcMain, protocol, session, utilityProcess } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createPluginRuntime, registerPluginScheme } = require('../src/electron/plugins/runtime');
const { CSP_HEADER } = require('../src/electron/contentSecurityPolicy');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-dashboard-plugin-'));
const source = path.join(scratch, 'fixture');
const root = path.resolve(__dirname, '../src/electron');
app.setPath('userData', path.join(scratch, 'profile'));
registerPluginScheme(protocol);
fs.mkdirSync(source);
fs.writeFileSync(path.join(source, 'backend.cjs'), 'exports.activate = async () => ({ call: () => process.pid });');
const surfaces = ['dashboard', 'dashboardPage'];
fs.writeFileSync(path.join(source, 'manifest.json'), JSON.stringify({
  tmApi: 1, id: 'dashboard-test', name: 'Dashboard test', version: '1.0.0', ui: 'ui.mjs', backend: 'backend.cjs', files: ['ui.mjs', 'backend.cjs'],
  views: ['Alpha', 'Beta'].map(title => ({ id: title.toLowerCase(), title, surfaces, defaultSurfaces: surfaces }))
}));
fs.writeFileSync(path.join(source, 'ui.mjs'), `
export function mount(container, context) {
  const input = document.createElement('input');
  const status = document.createElement('p');
  container.append(input, status);
  async function update(ctx) {
    const filter = await ctx.getDeviceFilter();
    status.textContent = [ctx.surface, ctx.viewId, ctx.period, filter.deviceId || 'all', ctx.visible].join(' ');
  }
  update(context);
  return {update};
}`);
let runtime;
const deadline = setTimeout(() => app.exit(1), 45000);
app.whenReady().then(async () => {
  const webPreferences = { preload: path.join(root, 'preload.js'), sandbox: true, contextIsolation: true, nodeIntegration: false };
  const main = new BrowserWindow({ show: false, webPreferences });
  const dash = new BrowserWindow({ width: 1100, height: 760, frame: false, webPreferences });
  const errors = [];
  dash.webContents.on('console-message', details => {
    if (details.level === 'error') errors.push(details.message);
  });
  let settings = { pluginsEnabled: true, pluginStates: {}, language: 'en', dashboardStageView: '2d' };
  for (const [channel, value] of Object.entries({
    'settings:get': settings, 'stats:get': null, 'dashboard:getHistory': { daily: [], monthly: [] },
    'app:getInfo': { platform: process.platform }, 'stream:status': {}, 'appearance:getNativeMaterial': null
  })) ipcMain.handle(channel, () => value);
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => callback({
    responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [CSP_HEADER] }
  }));
  runtime = createPluginRuntime({
    electron: { BrowserWindow, ipcMain, session, utilityProcess, dialog: {
      showOpenDialog: async () => ({ canceled: false, filePaths: [source] }), showMessageBox: async () => ({ response: 1 })
    } },
    userDataDir: scratch, getSettings: () => settings, getContext: () => ({}), getLocale: () => 'en', env: {},
    isMainSender: event => event.sender === main.webContents,
    isSurfaceSender: (event, surface) => surfaces.includes(surface) && event.sender === dash.webContents,
    persistPluginStates: pluginStates => { settings.pluginStates = pluginStates; },
    persistManagementSettings: patch => Object.assign(settings, patch),
    applySettingsPatch: patch => { Object.assign(settings, patch); runtime.settingsChanged(); }
  });
  await runtime.start();
  const manage = code => main.webContents.executeJavaScript(code);
  const js = code => dash.webContents.executeJavaScript(code);
  async function capture(name) {
    if (!process.env.TM_PLUGIN_EVIDENCE) return;
    fs.mkdirSync(process.env.TM_PLUGIN_EVIDENCE, { recursive: true });
    await js("Promise.allSettled(document.querySelector('.dash-tabs').getAnimations({subtree:true}).map(a => a.finished)).then(() => true)");
    await js('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))');
    const image = await dash.webContents.capturePage();
    fs.writeFileSync(path.join(process.env.TM_PLUGIN_EVIDENCE, 'dashboard-' + name + '.png'), image.toPNG());
  }
  async function wait(code, backendCount) {
    for (let i = 0; i < 150; i++) {
      if (await js(code) && (backendCount === undefined || runtime.manager.backendCount() === backendCount)) return;
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    throw new Error(code + ' timed out ' + await js('[document.visibilityState, dashPluginPane.innerText.slice(0,150)]') + ' backends=' + runtime.manager.backendCount() + errors.join('\n'));
  }
  await main.loadURL('about:blank');
  await dash.loadFile(path.join(root, 'renderer/dashboard/dashboard.html'));
  await wait("dashboardPlugins && !document.querySelector('.dash-plugin-tab')");
  await capture('native');
  if (process.argv.includes('--kit')) {
    await checkKit();
    assert.deepEqual(errors, []);
    console.log('Plugin UI kit, keyboard, theme, narrow layout and disposal passed');
    return;
  }
  async function checkKit() {
    dash.focus(); dash.webContents.focus();
    fs.writeFileSync(path.join(source, 'ui.mjs'), `
export function activate({ ui }) {
  return { mount(container, context) {
    if (!ui || context.ui !== ui) throw Error('Missing UI kit');
    const marks = ui.toolbar(ui.modelIcon('claude-opus-5-5'), ui.providerIcon('OpenAI'));
    marks.style.color = 'rgb(18, 52, 86)';
    marks.dataset.provider = ui.providerName('openai');
    marks.dataset.color = ui.providerColor('anthropic');
    if (ui.modelIcon('unknown') || ui.providerIcon('__proto__') || ui.providerColor('constructor') || ui.providerName('bad id')) throw Error('Unexpected provider');
    container.append(marks);
    const options = [{label:'Daily', value:'day'}, {label:'Monthly', value:'month'}, {label:'Annual', value:'year', disabled:true}];
    const periods = ui.segmentedControl({label:'Period', options});
    const reset = ui.button({label:'Reset', onClick: () => periods.querySelector('input').click()});
    const search = ui.searchInput({label:'Search projects'});
    const period = ui.select({label:'Group by', options});
    const controls = ui.toolbar(periods, period, ui.tooltip(period, 'Select a period'), ui.toggle({label:'Active only'}),
      ui.slider({label:'Threshold', min:120, max:200, value:160}), search, reset, ui.tooltip(reset, 'Reset period'), ui.tooltip(search, 'Search help'));
    const chart = ui.chart({label:'Usage over time', width:640, height:84});
    const line = document.createElementNS(chart.namespaceURI, 'polyline');
    line.setAttribute('points','0,74 80,64 160,70 240,48 320,50 400,24 480,44 560,14 640,8');
    chart.append(line);
    const columns = [{label:'Project'}, {label:'Tokens', numeric:true, sort:'descending'}];
    const rows = [['Desktop', '12,304'], ['Dashboard', '9,120'], ['<Local>', '470']];
    const render = () => ui.table({label:'Usage', columns, rows:rows.filter(row => row[0].includes(search.value)), empty:'No projects'});
    let table = render();
    search.oninput = () => table.replaceWith(table = render());
    container.append(ui.card({title:'Project usage', actions: controls, content:chart}), table);
    return {update(next) { if (next.ui !== ui) throw Error('Changed UI kit'); }};
  }};
}`);
    await manage("tokenMonitor.plugins.importPackage('directory').then(p => tokenMonitor.plugins.install(p.token, {trustInstall:true}))");
    await wait("!!document.querySelector('.dash-plugin-tab')");
    // A plugin page used to cancel every native tab transition in its layout pass.
    await js("applyReduceMotionPreference('off')");
    const slide = async (target, indicator) => {
      const duration = await js(`(async () => {
        const marker = document.querySelector('${indicator}');
        marker.getAnimations().forEach(animation => animation.finish());
        document.querySelector('${target}').click();
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const move = marker.getAnimations().find(animation => animation.transitionProperty === 'transform');
        return move?.effect.getTiming().duration ?? 0;
      })()`);
      assert.equal(duration, 220, target);
    };
    await slide('#periodSelect .seg-btn:not(.active)', '#periodSelect .seg-indicator');
    await slide('#periodSelect [data-period=today]', '#periodSelect .seg-indicator');
    await slide('#trendsTab', '.dash-tabs .seg-indicator');
    await slide('#activityTab', '.dash-tabs .seg-indicator');
    await slide('.dash-plugin-tab', '.dash-tabs .seg-indicator');
    await wait("!!dashPluginPane.querySelector('.tm-ui-toolbar .select-control-trigger')");
    assert.ok(await js(`(() => {
      const marks = dashPluginPane.querySelector('[data-provider="OpenAI"]');
      return marks?.dataset.color === TokenMonitorUsageCharts.modelColors.claude &&
        ['claude','codex'].every(id => {
          const mark = marks.querySelector('.row-icon-' + id);
          return mark && getComputedStyle(mark).color === getComputedStyle(marks).color &&
            getComputedStyle(mark).opacity === '1' && mark.getAttribute('aria-hidden') === 'true' && mark.offsetWidth > 0 && getComputedStyle(mark).maskImage !== 'none';
        });
    })()`), 'a locally imported plugin can use native model and provider marks');
    await slide('#dashPluginPane .tm-ui-radio[value=month]', '#dashPluginPane .tm-ui-indicator');
    // A plugin can reset the selection without dispatching input or change.
    assert.ok(await js(`(() => {
      const group = dashPluginPane.querySelector('.tm-ui-segments');
      const day = group.querySelector('[value=day]');
      const year = group.querySelector('[value=year]');
      const marker = group.querySelector('.tm-ui-indicator');
      marker.getAnimations().forEach(a => a.finish());
      let events = 0;
      const count = () => events++;
      group.addEventListener('input', count);
      group.addEventListener('change', count);
      day.checked = true;
      group.removeEventListener('input', count);
      group.removeEventListener('change', count);
      const start = day.parentElement.getBoundingClientRect().left;
      year.disabled = false;
      year.click();
      const from = marker.getBoundingClientRect().left;
      marker.getAnimations().forEach(a => a.finish());
      year.disabled = true;
      return !events && year.checked && Math.abs(from - start) < 1;
    })()`), 'slide starts at the programmatically selected day');
    await slide('#dashPluginPane .tm-ui-radio[value=day]', '#dashPluginPane .tm-ui-indicator');
    await js("window.kitNode = s => dashPluginPane.querySelector(s); kitNode('.tm-ui-radio').focus()");
    dash.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Right' });
    dash.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Right' });
    await wait("kitNode('.tm-ui-radio:checked').value === 'month'");
    assert.equal(await js("kitNode('.tm-ui-range').value"), '160');
    assert.equal(await js("kitNode('tbody tr:last-child td').textContent"), '<Local>');
    await js("kitNode('.tm-ui-button').click(); kitNode('.tm-ui-button').focus()");
    await wait("kitNode('.tm-ui-radio:checked').value === 'day'");
    await wait("!!kitNode('.tm-ui-tooltip:popover-open')");
    await capture('kit-tooltip');
    await js("kitNode('.tm-ui-button').blur()");
    await wait("!kitNode('.tm-ui-tooltip:popover-open')");
    assert.equal(await js("TokenMonitorPluginUiKit.create(document).input({ type:'range', min:100, max:200, step:5, value:150 }).value"), '150');
    const inputHint = "document.getElementById(kitNode('.tm-ui-search').getAttribute('aria-describedby')).matches(':popover-open')";
    dash.webContents.sendInputEvent({ type: 'mouseMove', x: 5, y: 5 });
    await js("kitNode('.tm-ui-search').focus()");
    await wait(inputHint);
    await js("kitNode('.tm-ui-search').blur()");
    await wait('!' + inputHint);
    const center = await js("(() => { const r = kitNode('.tm-ui-search').getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()");
    dash.webContents.sendInputEvent({ type: 'mouseMove', ...center });
    await wait(inputHint);
    dash.webContents.sendInputEvent({ type: 'mouseMove', x: 5, y: 5 });
    await wait('!' + inputHint);
    await js("document.documentElement.classList.add('native-liquid-glass')");
    await js("document.documentElement.style.background = 'linear-gradient(120deg, #182334, #30496b 32%, #151820 65%, #273844)'");
    assert.ok(await js("Math.abs(kitNode('.tm-ui-button').offsetTop - kitNode('.tm-ui-select + .select-control-trigger').offsetTop) < 5"));
    const trigger = "kitNode('.tm-ui-select + .select-control-trigger')";
    const selectHint = `document.getElementById(${trigger}.getAttribute('aria-describedby')).matches(':popover-open')`;
    const point = await js(`(() => { const r = ${trigger}.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`);
    dash.webContents.sendInputEvent({ type: 'mouseMove', ...point });
    await wait(selectHint);
    await wait("kitNode('.tm-ui-tooltip:popover-open.content-blur-surface') && document.querySelector('#dashShell.content-blur-source') !== null");
    await js("kitNode('.tm-ui-tooltip:popover-open').getAnimations().map(a => a.finish()).length");
    await capture('kit-select-hover');
    dash.webContents.sendInputEvent({ type: 'mouseMove', x: 5, y: 5 });
    await wait('!' + selectHint);
    await js("kitNode('.tm-ui-radio:checked').focus()");
    dash.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Tab' });
    dash.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Tab' });
    await wait(`document.activeElement === ${trigger}`);
    await wait(selectHint);
    await capture('kit-select-focus');
    await js(`${trigger}.blur()`);
    await wait('!' + selectHint);
    await capture('kit-dark');
    await wait("!document.querySelector('#dashShell.content-blur-source')");
    const compareStyles = async (kit, native, properties) => {
      const readStyles = selector => js(`(() => {
        const style = getComputedStyle(document.querySelector(${JSON.stringify(selector)}));
        return Object.fromEntries(${JSON.stringify(properties)}.map(key => [key, style[key]]));
      })()`);
      assert.deepEqual(await readStyles(kit), await readStyles(native), kit);
    };
    await compareStyles('.tm-ui-card', '.dash-glass-card', ['backgroundColor', 'borderColor', 'borderRadius', 'padding']);
    await compareStyles('.tm-ui-title', '.dash-section-title', ['fontWeight', 'fontSize', 'letterSpacing', 'opacity']);
    await compareStyles('.tm-ui-indicator', '#periodSelect .seg-indicator', ['backgroundColor', 'boxShadow', 'borderColor']);
    await compareStyles('.tm-ui-search', '#dashTrendFilterSearch', ['padding', 'backgroundColor', 'borderRadius']);
    assert.equal(await js("getComputedStyle(kitNode('.tm-ui-table th')).backgroundColor"), 'rgba(0, 0, 0, 0)');
    dash.webContents.send('appearance:nativeMaterial', { colorScheme: 'light' });
    await wait("getComputedStyle(document.documentElement).colorScheme === 'light'");
    await js("document.documentElement.style.background = 'linear-gradient(120deg, #f6f9fb, #dce9fb 35%, #f8f6f1)'");
    await capture('kit-light');
    await js("kitNode('.tm-ui-search').focus()");
    await wait(inputHint);
    await js("kitNode('.tm-ui-tooltip:popover-open').getAnimations().map(a => a.finish()).length");
    await capture('kit-tooltip-light');
    await js("document.getElementById('dashTooltip').showPopover()");
    const material = ['backgroundColor', 'backgroundImage', 'boxShadow', 'borderColor', 'borderRadius',
      'backdropFilter', 'padding', 'fontSize', 'lineHeight', 'color', 'transitionDuration'];
    await compareStyles('.tm-ui-tooltip:popover-open', '#dashTooltip', material);
    for (const mode of ['flat', 'native-high-contrast', 'native-reduced-transparency', 'native-material-opaque']) {
      const root = mode === 'flat' ? 'document.body' : 'document.documentElement';
      await js(`${root}.classList.add('${mode}')`);
      await compareStyles('.tm-ui-tooltip:popover-open', '#dashTooltip', material);
      if (mode !== 'native-high-contrast') {
        assert.equal(await js("getComputedStyle(kitNode('.tm-ui-tooltip:popover-open')).backgroundImage"), 'none');
      }
      await js(`${root}.classList.remove('${mode}')`);
    }
    await js("document.getElementById('dashTooltip').hidePopover(); kitNode('.tm-ui-search').blur()");
    await wait('!' + inputHint);
    await js("applyReduceMotionPreference('on'); kitNode('.tm-ui-card').style.width = '320px'");
    assert.equal(await js("kitNode('.tm-ui-radio:checked').value"), 'day');
    await js("kitNode('.tm-ui-radio[value=month]').click()");
    assert.equal(await js("kitNode('.tm-ui-radio:checked').value"), 'month');
    assert.ok(await js("kitNode('.tm-ui-indicator').getAnimations().every(a => a.effect.getTiming().duration < 1)"));
    await wait("kitNode('.tm-ui-indicator').getAnimations().length === 0");
    assert.ok(await js("kitNode('.tm-ui-indicator').parentElement === kitNode('.tm-ui-radio:checked').parentElement"));
    assert.ok(await js("parseFloat(getComputedStyle(kitNode('.tm-ui-indicator')).transitionDuration) < .001"));
    assert.ok(await js("kitNode('.tm-ui-card').scrollWidth <= kitNode('.tm-ui-card').clientWidth"));
    assert.ok(await js("parseFloat(getComputedStyle(kitNode('.tm-ui-caption')).transitionDuration) < .001"));
    assert.ok(await js("parseFloat(getComputedStyle(kitNode('.tm-ui-tooltip')).transitionDuration) < .001"));
    await capture('kit-narrow');
    await js("kitNode('.tm-ui-search').value = 'missing'; kitNode('.tm-ui-search').dispatchEvent(new Event('input'))");
    await wait("kitNode('.tm-ui-empty')?.textContent === 'No projects'");
    assert.ok(await js(`(() => {
      const ui = TokenMonitorPluginUiKit.create(document);
      const group = ui.settingsGroup({ title: 'Alerts', description: 'Notifications' });
      const enabled = ui.switch();
      const primary = ui.button({ label: 'Save', variant: 'primary' });
      const danger = ui.button({ label: 'Delete', variant: 'danger', disabled: true });
      const icon = ui.button({ label: 'Reset', icon: document.createElement('span') });
      const status = ui.feedback({ state: 'loading', message: 'Saving' });
      group.append(ui.settingsRow({ title: 'Enabled', control: enabled, description: 'Desktop alerts' }),
        ui.actions(primary, danger, icon), status);
      kitNode('.tm-ui-card').append(group);
      enabled.labels[0].click();
      return enabled.checked && enabled.offsetWidth === 34 && kitNode('.tm-ui-toggle input').offsetWidth < 34 &&
        getComputedStyle(primary).color !== getComputedStyle(danger).color && danger.disabled &&
        icon.getAttribute('aria-label') === 'Reset' && status.getAttribute('role') === 'status' &&
        status.textContent === 'Saving' && group.scrollWidth <= group.clientWidth;
    })()`));
    // The settings host normally stretches form fields to the panel width.
    const sizes = await js(`(() => {
      const ui = TokenMonitorPluginUiKit.create(document);
      const panel = document.createElement('div');
      panel.className = 'settings-panel';
      const toggle = ui.toggle({ label: 'Test' });
      const periods = ui.segmentedControl({ label: 'Period', options: [{ label: 'Day', value: 'day' }] });
      panel.append(toggle, periods);
      kitNode('.tm-ui-card').append(panel);
      return [getComputedStyle(toggle).display, toggle.querySelector('input').offsetWidth, periods.querySelector('input').offsetWidth];
    })()`);
    assert.equal(sizes[0], 'flex');
    assert.ok(sizes[1] > 0 && sizes[1] < 34);
    assert.equal(sizes[2], 1);
    await manage("tokenMonitor.plugins.setEnabled('dashboard-test', false)");
    await wait("!document.querySelector('.tm-ui-card, .tm-ui-tooltip')");
  }
  await manage("tokenMonitor.plugins.importPackage('directory').then(p => tokenMonitor.plugins.install(p.token, {trustInstall:true}))");
  await wait("dashPluginCards.querySelectorAll('input').length === 2");
  await js("dashPluginCards.scrollIntoView({behavior:'instant'}); dashPluginCards.querySelector('input').value = 'draft'");
  await wait("dashPluginCards.getBoundingClientRect().bottom <= innerHeight + 1 && dashPluginCards.innerText.includes('dashboard alpha today all true')", 1);
  await capture('cards');
  assert.equal(runtime.manager.backendCount(), 1);
  dash.setSize(820, 720);
  await wait("dashPluginCards.firstElementChild.offsetWidth === dashPluginCards.clientWidth");
  await js("dashPluginCards.scrollIntoView({block:'end', behavior:'instant'})");
  await wait("dashPluginCards.getBoundingClientRect().bottom <= innerHeight + 1 && dashPluginCards.innerText.includes('dashboard beta today all true')");
  await capture('narrow');
  dash.setSize(1100, 760);
  await wait("dashPluginCards.firstElementChild.offsetWidth < dashPluginCards.clientWidth");
  await js("dashPluginCards.querySelectorAll('button')[1].click()");
  await wait("dashPluginCards.firstElementChild.dataset.pluginRef === 'dashboard-test/beta'");
  await js("dashPluginCards.querySelectorAll('button')[2].click()");
  await wait("dashPluginCards.firstElementChild.offsetWidth === dashPluginCards.clientWidth");
  const cardPid = await js("tokenMonitorTrustedPlugins.call('dashboard-test', 'pid')");
  await js("document.querySelector('[data-tab=\"plugin:dashboard-test/alpha\"]').click()");
  await wait("dashPluginPane.innerText.includes('dashboardPage alpha today all true')", 1);
  await capture('page');
  const pid = await js("tokenMonitorTrustedPlugins.call('dashboard-test', 'pid')");
  assert.equal(runtime.manager.backendCount(), 1);
  await js("document.querySelectorAll('.dash-plugin-tab')[1].click()");
  await wait("dashPluginPane.innerText.includes('dashboardPage beta today all true')", 1);
  assert.equal(await js("tokenMonitorTrustedPlugins.call('dashboard-test', 'pid')"), pid);
  assert.equal(pid, cardPid);
  await js("activityTab.click(); dashPluginCards.scrollIntoView({behavior:'instant'})");
  await wait("dashPluginCards.innerText.includes('dashboard alpha today all true')", 1);
  assert.equal(await js("tokenMonitorTrustedPlugins.call('dashboard-test', 'pid')"), cardPid);
  await js("document.querySelectorAll('.dash-plugin-tab')[1].click()");
  await wait("dashPluginPane.innerText.includes('dashboardPage beta today all true')", 1);
  assert.equal(await js("tokenMonitorTrustedPlugins.call('dashboard-test', 'pid')"), cardPid);
  dash.hide();
  runtime.refreshWindowVisibility(dash);
  assert.equal(runtime.manager.backendCount(), 0);
  // Wait for Chromium to observe the hide before restoring the test window.
  await wait("document.visibilityState === 'hidden'");
  dash.setAlwaysOnTop(true);
  if (process.platform === 'darwin') app.show();
  dash.show();
  dash.moveTop();
  dash.focus();
  dash.webContents.focus();
  runtime.refreshWindowVisibility(dash);
  await wait("dashPluginPane.innerText.includes('dashboardPage beta today all true')", 1);
  dash.setAlwaysOnTop(false);
  await js("periodSelect.querySelector('[data-period=month]').click()");
  await wait("dashPluginPane.innerText.includes('dashboardPage beta month all true')");
  await js('activityTab.click()');
  await wait("dashPluginCards.offsetWidth && dashPluginCards.lastElementChild.querySelector('input').value === 'draft'");
  await js("dashSettingsTrigger.click(); dashPluginOrderList.querySelectorAll('button')[1].click()");
  await wait("document.querySelector('.dash-plugin-tab').textContent === 'Beta'");
  await js("dashSettings.hidePopover(); document.querySelector('.dash-plugin-tab').click()");
  await wait("dashPluginPane.innerText.includes('dashboardPage beta month all true')");
  dash.setSize(720, 700);
  await wait("dashPluginMore.offsetWidth && dashPluginMenu.querySelector('.dash-plugin-option:not(.hidden)')");
  await js('dashPluginMore.click()');
  await wait("dashPluginMenu.matches(':popover-open')");
  await capture('overflow');
  await js("Array.from(dashPluginMenu.children).find(button => button.textContent === 'Alpha').click()");
  await wait("dashPluginPane.innerText.includes('dashboardPage alpha month all true') && !dashPluginMenu.matches(':popover-open')");
  dash.setSize(1100, 760);
  await wait("document.querySelector('.dash-plugin-tab.active')?.textContent === 'Alpha' && !dashPluginMore.offsetWidth");
  await manage("tokenMonitor.plugins.place('dashboard-test/alpha', 'dashboardPage', false)");
  await wait("activityPane.offsetWidth && document.querySelectorAll('.dash-plugin-tab').length === 1");
  // A second package can use the same title without sharing the first page's identity.
  const manifestFile = path.join(source, 'manifest.json');
  const other = JSON.parse(fs.readFileSync(manifestFile));
  other.id = 'another-plugin';
  other.views = [{ id: 'other', title: 'Beta', surfaces: ['dashboardPage'], defaultSurfaces: ['dashboardPage'] }];
  fs.writeFileSync(manifestFile, JSON.stringify(other));
  await manage("tokenMonitor.plugins.importPackage('directory').then(p => tokenMonitor.plugins.install(p.token, {trustInstall:true}))");
  await wait("document.querySelectorAll('.dash-plugin-tab').length === 2");
  assert.equal(await js("new Set([...document.querySelectorAll('.dash-plugin-tab')].map(tab => tab.textContent)).size"), 2);
  await js("document.querySelectorAll('.dash-plugin-tab')[1].click()");
  await wait("dashPluginPane.innerText.includes('dashboardPage other month all true')");
  await manage("tokenMonitor.plugins.setEnabled('another-plugin', false)");
  await wait("activityPane.offsetWidth && document.querySelector('.dash-plugin-tab').textContent === 'Beta'");
  await js("document.querySelector('.dash-plugin-tab').click()");
  await manage("tokenMonitor.plugins.setEnabled('dashboard-test', false)");
  await wait("!document.querySelector('.dash-plugin-tab') && !dashPluginPane.offsetWidth && activityPane.offsetWidth && !dashPluginCards.children.length");
  assert.deepEqual(errors, []);
  console.log('Dashboard plugin cards, pages, period, drafts, live install and disable passed');
}).then(() => finish(0), error => { console.error(error); return finish(1); });
async function finish(code) {
  clearTimeout(deadline);
  await runtime?.dispose();
  for (const win of BrowserWindow.getAllWindows()) win.destroy();
  try { fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 4 }); }
  catch (error) { console.error(error); code = 1; }
  app.exit(code);
}
