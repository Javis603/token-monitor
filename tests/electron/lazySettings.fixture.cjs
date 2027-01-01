'use strict';

// Run with Electron. Exercise the real widget and preload with synthetic IPC,
// never the user's profile, account stores, collector or network.
const { app, BrowserWindow, ipcMain, session } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { desktopSettings } = require('../fixtures/desktopSettings');
const { limitAccountFormsForRenderer } = require('../../src/electron/limits/accountSettings');
const { contentSecurityPolicyForRequest } = require('../../src/electron/contentSecurityPolicy');
const { MESSAGES } = require('../../src/electron/renderer/i18n');

app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'tm-lazy-settings-')));
const desktop = path.resolve(__dirname, '../../src/electron');
const preload = path.join(desktop, 'preload.js');
const period = { totalTokens: 100, costUsd: 1, sessions: [], models: {}, clients: {}, devices: [] };
const stats = { periods: { today: period, month: period, allTime: period }, devices: [], limits: { providers: [] } };
let settings = { ...desktopSettings(), limitAccountForms: limitAccountFormsForRenderer(), language: 'en', reduceMotion: 'on', systemMonitorEnabled: true };
const writes = [];
const shares = [];
const cursorRequests = [];
const handlers = {
  'settings:get': () => settings,
  'settings:update': (_, patch) => {
    writes.push(patch);
    settings = { ...settings, ...patch };
    return settings;
  },
  'stats:get': () => stats,
  'system:read': () => ({ generation: 1, share: shares.at(-1) === true, shareTarget: 'hub' }),
  'system:set-share': (_, share) => {
    shares.push(share);
    return { generation: 1, share, shareTarget: 'hub' };
  },
  'app:getInfo': () => ({ version: 'fixture', platform: process.platform }),
  'appearance:getBackgroundImage': () => null,
  'appearance:getNativeMaterial': () => null,
  'antigravity:accounts': () => [{ id: 'antigravity-a' }],
  'mimo:accounts': () => [{ id: 'mimo-a' }],
  'workbuddy:accounts': () => [{ id: 'workbuddy-a' }],
  'cursor:isKeychainEnabled': () => false,
  'cursor:status': (_, options) => {
    cursorRequests.push(options);
    return { accounts: [], loggedIn: false };
  },
  'hub:getInfo': () => ({ mode: 'local', devices: [] }),
  'stream:status': () => ({ connected: true, mode: 'local' }),
  'plugins:list': () => ({ enabled: true, plugins: [] }),
  'plugins:catalog': () => ({ entries: [], sources: [] })
};

async function run() {
  ipcMain.handle('limits:accountSlots:list', () => ({ ok: true, accounts: [] }));
  for (const [, channel] of fs.readFileSync(preload, 'utf8').matchAll(/ipcRenderer\.invoke\('([^']+)'/g)) {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, handlers[channel] || (() => channel.endsWith(':accounts') ? [] : {}));
  }
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_, done) => done({ cancel: true }));
  session.defaultSession.webRequest.onHeadersReceived((details, done) => done({
    responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [contentSecurityPolicyForRequest()] }
  }));
  const win = new BrowserWindow({ show: true, width: 400, height: 820,
    webPreferences: { preload, sandbox: true, contextIsolation: true, backgroundThrottling: false } });
  const wc = win.webContents;
  const errors = [];
  wc.on('console-message', event => {
    if (event.level === 'error') { errors.push(event.message); console.error(event.message); }
  });
  const js = code => wc.executeJavaScript(code, true);
  async function until(expression) {
    for (let i = 0; i < 150; i++) {
      if (await js(expression)) return;
      await delay(40);
    }
    throw Error('Timed out waiting for ' + expression);
  }
  const file = path.join(desktop, 'renderer/index.html');
  await win.loadFile(file);
  await until('initialSettingsApplied && Boolean(state.stats)');
  await until('window.SystemMonitor?.active === true');
  assert.equal(await js('window.TokenMonitorCanHibernateWidget()'), true);
  for (const id of ['antigravity', 'mimo', 'workbuddy']) await until(`state.settings.${id}ManagedAccounts?.[0]?.id === "${id}-a"`);
  await until('Boolean(legacyAccountOwners.cursor.state.cursorAccount.status)');
  assert.deepEqual(cursorRequests, [{ force: false, discover: true }]);
  const cli = { ok: true, activeId: 'a', activeAccountKey: 'a', accounts: [{ id: 'a', accountKey: 'a', enabled: true }] };
  wc.send('antigravity:cliAccountsChanged', cli);
  await until('legacyAccountOwners.antigravity.cli.activeId === "a"');
  for (const view of await js('[...viewBreakdownValues]')) {
    await js(`setBreakdown(${JSON.stringify(view)}, { allowHidden: true }); render()`);
  }
  await js('setBreakdown("home")');
  assert.equal(await js('els.settingsPanel.querySelectorAll("input, button, select").length'), 0);
  assert.equal(await js('Boolean(syncContentForm || displaySettings || periodChips)'), false);
  settings = { ...settings, language: 'ja', showLiveDot: false, windowBehavior: 'normal' };
  wc.send('settings:push', settings);
  await until('document.documentElement.lang === "ja"');
  const updated = { ...stats, periods: { ...stats.periods, today: { ...period, totalTokens: 200 } } };
  wc.send('stats:push', { event: 'stats', data: { stats: updated } });
  await until('state.stats.periods.today.totalTokens === 200');
  assert.equal(await js('els.pinButton.classList.contains("active")'), false);
  assert.equal(await js('document.getElementById("languageInput")'), null);
  win.focus();
  wc.focus();
  await js('els.settingsButton.focus()');
  await until('document.activeElement === els.settingsButton');
  for (const type of ['keyDown', 'char', 'keyUp']) wc.sendInputEvent({ type, keyCode: type === 'char' ? '\r' : 'Enter' });
  await until('isSettingsPanelOpen() && els.languageInput?.value === "ja"');
  assert.equal(await js('els.windowBehaviorInput.value'), 'normal');
  assert.equal(await js('document.getElementById("monitorShareRow").classList.contains("hidden")'), false);
  await until('document.getElementById("monitor-share").disabled === false');
  await js('document.getElementById("monitor-share").click()');
  assert.equal(shares.length, 1);
  await js('els.periodMonthModeInput.value = "last30"; els.periodMonthModeInput.dispatchEvent(new Event("change", { bubbles: true }))');
  await until('state.settings.periodMonthMode === "last30"');
  assert.deepEqual(writes.splice(0), [{ periodMonthMode: 'last30' }]);
  assert.ok(await js('periodChips.size > 0'));
  assert.equal(await js('els.liveDotInput.checked'), false);
  await js('document.querySelector("[data-settings-section=limits]").click()');
  assert.ok(await js('accountSlotPanels.size > 0 && els.limitProviderCheckboxes.querySelectorAll(".limit-provider-row").length > 0'));
  await js('void (window.firstPanel = accountSlotPanels.values().next().value)');
  await js('document.querySelector("[data-settings-section=general]").click()');
  assert.equal(await js('document.getElementById("generalSettingsDetails").inert'), false);
  await js('window.draft = els.hubUrlInput; draft.value = "unfinished"; draft.dispatchEvent(new Event("input")); els.settingsButton.click()');
  assert.equal(await js('isSettingsPanelOpen()'), false);
  wc.send('settings:open');
  await until('isSettingsPanelOpen()');
  assert.equal(await js('draft === els.hubUrlInput && draft.value === "unfinished"'), true);
  await js('document.querySelector("[data-settings-section=limits]").click()');
  assert.equal(await js('firstPanel === accountSlotPanels.values().next().value'), true);
  for (const locale of Object.keys(MESSAGES)) {
    await js(`els.languageInput.value = ${JSON.stringify(locale)}; els.languageInput.dispatchEvent(new Event("change", { bubbles: true }))`);
    await until(`document.documentElement.lang === ${JSON.stringify(locale)}`);
    assert.equal(await js('document.querySelector("[data-i18n=\\"settings.language.label\\"]").textContent'), MESSAGES[locale]['settings.language.label']);
  }
  assert.deepEqual(writes.map(patch => patch.language), Object.keys(MESSAGES));
  await js('els.settingsButton.click(); openTrendCollectionSettings()');
  assert.equal(await js('document.activeElement === els.trendCollectionInput'), true);
  await win.loadFile(file);
  wc.send('settings:open', 'notch');
  await until('isSettingsPanelOpen() && state.settingsSections.window');
  assert.equal(await js('document.querySelectorAll("#languageInput").length'), 1);
  await win.loadFile(file);
  await until('initialSettingsApplied && Boolean(state.stats)');
  await js('openHomeSettings()');
  assert.equal(await js('isSettingsPanelOpen() && state.settingsSections.main && state.mainSettingsView === "home"'), true);
  // Adding or editing from the Subscriptions page needs the sheet before Settings has opened.
  settings = { ...settings, language: 'ja', subscriptions: [{ id: 'plan-a', provider: 'claude', kind: 'recurring', periods: [{ id: 'period-a', planName: 'Pro', amountMinor: 2000, currency: 'USD', interval: 'month', startDate: '2026-01-05' }] }] };
  for (const [selector, step] of [['.subs-head-add', 'picker'], ['button.subs-row', 'summary']]) {
    await win.loadFile(file);
    await until('initialSettingsApplied && Boolean(state.stats)');
    await js('setBreakdown("subscriptions", { allowHidden: true }); render()');
    await until(`Boolean(els.subscriptionsPanel.querySelector(${JSON.stringify(selector)}))`);
    assert.equal(await js('Boolean(document.getElementById("settingsMarkup"))'), true);
    await js(`els.subscriptionsPanel.querySelector(${JSON.stringify(selector)}).click()`);
    await until('subscriptionEditorOpen() && els.subscriptionAddDetails.matches(":popover-open")');
    assert.equal(await js('isSettingsPanelOpen()'), false);
    assert.equal(await js('els.subscriptionEditorHost.querySelector(".subs-editor").dataset.step'), step);
    assert.equal(await js('els.subscriptionCloseEditor.getAttribute("aria-label")'), MESSAGES.ja['subscriptions.summary.close']);
    if (step === 'picker') {
      await js('els.subscriptionEditorHost.querySelector(".subs-picker-item").click()');
      await until('els.subscriptionEditorHost.querySelector(".subs-editor-currency")?.nextElementSibling?.classList.contains("select-control-trigger")');
    }
    await js('els.subscriptionCloseEditor.click()');
    await until('!subscriptionEditorOpen() && !els.subscriptionEditorHost.children.length');
    await js('els.settingsButton.click()');
    assert.equal(await js('isSettingsPanelOpen() && els.languageInput.value'), 'ja');
  }
  assert.deepEqual(errors, []);
  console.log('Lazy settings and seven language switches passed');
}

app.whenReady().then(run).then(() => app.exit(0), error => { console.error(error); app.exit(1); });
