'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { createCodexAccountControl } = require('../../src/electron/providers/codex/accountControl');
const { createLimitWindowsView } = require('../../src/electron/renderer/limits/windowsView');
const limitPresentationApi = require('../../src/electron/renderer/limits/providerPresentation');
const limitDisplayMode = require('../../src/electron/renderer/limits/displayMode');
const limitResetMotion = require('../../src/electron/renderer/limits/resetMotion');
const limitWindowLabels = require('../../src/shared/limits/windowLabels');
const limitWindowTextApi = require('../../src/shared/limits/windowText');
const balanceDisplay = require('../../src/shared/limits/balanceDisplay');
const accountIdentityApi = require('../../src/electron/renderer/accountIdentity');
const antigravityPresentation = require('../../src/electron/renderer/providers/antigravity/presentation');
const subscriptionApi = require('../../src/shared/subscriptionDisplay');
const subscriptionText = require('../../src/shared/subscriptionText');
const currencyApi = require('../../src/shared/currency');
const { translate } = require('../../src/electron/renderer/i18n');

function createDom() {
  const makeNode = (tag) => {
    const classNames = new Set();
    const attrs = new Map();
    const listeners = new Map();
    const styleProps = new Map();
    const node = {
      tagName: tag.toUpperCase(),
      children: [],
      dataset: {},
      textContent: '',
      title: '',
      tabIndex: undefined,
      style: {
        setProperty: (k, v) => styleProps.set(k, String(v)),
        removeProperty: (k) => styleProps.delete(k),
        getPropertyValue: (k) => styleProps.get(k) || ''
      },
      classList: {
        add: (...names) => names.filter(Boolean).forEach((name) => classNames.add(name)),
        remove: (...names) => names.forEach((name) => classNames.delete(name)),
        toggle: (name, force) => {
          const next = force === undefined ? !classNames.has(name) : Boolean(force);
          if (next) classNames.add(name);
          else classNames.delete(name);
          return next;
        },
        contains: (name) => classNames.has(name)
      },
      get className() { return [...classNames].join(' '); },
      set className(value) {
        classNames.clear();
        String(value || '').split(/\s+/).filter(Boolean).forEach((name) => classNames.add(name));
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.has(k) ? attrs.get(k) : null,
      removeAttribute: (k) => attrs.delete(k),
      addEventListener: (event, fn) => listeners.set(event, fn),
      matches: () => false,
      append: (...items) => {
        for (const item of items) {
          if (item == null) continue;
          node.children.push(typeof item === 'string' ? { tagName: '#text', textContent: item, children: [] } : item);
        }
      },
      querySelector: (selector) => walk(node).find((child) => child !== node && matchesSelector(child, selector)) || null,
      querySelectorAll: (selector) => walk(node).filter((child) => child !== node && matchesSelector(child, selector)),
      get text() {
        return node.children.length
          ? `${node.textContent}${node.children.map((child) => child.text ?? child.textContent ?? '').join('')}`
          : node.textContent;
      }
    };
    return node;
  };
  const matchesSelector = (node, selector) => {
    if (selector.startsWith('.')) return Boolean(node.classList?.contains(selector.slice(1)));
    return false;
  };
  const walk = (node) => {
    const out = [node];
    for (const child of node.children || []) out.push(...walk(child));
    return out;
  };
  return {
    document: {
      createElement: makeNode,
      createTextNode: (textContent) => ({ tagName: '#text', textContent, children: [] }),
      querySelectorAll: () => []
    },
    walk
  };
}

function createView(dom, { showLimitUsed = false, showLimitSource = true } = {}) {
  const t = (key, params) => translate('en', key, params);
  const settings = { showLimitUsed, showLimitSource };
  const accountControl = createCodexAccountControl({
    document: dom.document,
    translate: t
  });
  return createLimitWindowsView({
    document: dom.document,
    t,
    settings: () => settings,
    currentLocale: () => 'en-US',
    presentation: limitPresentationApi,
    provenanceContext: () => ({ syncActive: false, localDeviceId: 'dev-1', devices: [] }),
    motion: limitResetMotion,
    tooltip: { hasOpened: () => false, markOpened() {}, release() {} },
    formatCompact: (v) => String(v),
    compactTokenThreshold: () => 1000,
    formatMoney: balanceDisplay.formatMoney,
    formatCompactMoney: balanceDisplay.formatCompactMoney,
    formatPercent: (v) => Number.isFinite(Number(v)) ? `${Math.round(Number(v))}%` : '--',
    formatDuration: limitPresentationApi.limitDurationText,
    formatLimitBoundary: limitPresentationApi.limitBoundaryText,
    limitFillPercent: limitDisplayMode.limitFillPercent,
    limitModeSuffix: limitDisplayMode.limitModeSuffix,
    optionalFiniteNumber: (value) => {
      if (value === null || value === undefined || value === '') return null;
      const number = Number(value);
      return Number.isFinite(number) ? number : null;
    },
    colorWithAlpha: (color, alpha) => `rgba(0,0,0,${alpha})${color}`,
    applyBarScale: (fill, scale) => fill.style.setProperty('--bar-scale', String(scale)),
    creditsAmount: balanceDisplay.creditsAmount,
    creditsCurrency: balanceDisplay.creditsCurrency,
    creditsMeterPercent: balanceDisplay.creditsMeterPercent,
    isCreditsWindow: balanceDisplay.isCreditsWindow,
    spendWindow: balanceDisplay.spendWindow,
    limitWindowLabel: limitWindowLabels.limitWindowLabel,
    limitWindowText: limitWindowTextApi.limitWindowText,
    mimoAccountGroups: limitWindowLabels.mimoAccountGroups,
    mimoProductLabel: limitWindowLabels.mimoProductLabel,
    accountIdentity: accountIdentityApi,
    accountControl,
    codexAccounts: { matchesActive: () => false, switchTarget: () => null, canSwitchSystemAccount: () => false },
    hasMark: () => true,
    formatAgo: (ms) => `${Math.round(ms / 60000)}m ago`,
    openExternal: () => {},
    subscriptionApi,
    subscriptionText,
    currencyApi,
    formatCost: (v) => `$${Number(v).toFixed(2)}`,
    subscriptions: () => [],
    subscriptionAccounts: () => [],
    monthClientCosts: () => ({}),
    accountRefresh: {
      available: () => true,
      probes: () => [],
      refresh: async () => ({ ok: true })
    }
  });
}

test('Antigravity renders active badge on live row and cached states on remembered rows', () => {
  const nowMs = Date.now();
  const future5h = new Date(nowMs + 2 * 3_600_000).toISOString();
  const futureWeekly = new Date(nowMs + 3 * 86_400_000).toISOString();
  const past5h = new Date(nowMs - 30 * 60_000).toISOString();
  const seen2hAgo = new Date(nowMs - 2 * 3_600_000).toISOString();
  const seen5hAgo = new Date(nowMs - 5 * 3_600_000).toISOString();

  const providers = [
    {
      provider: 'antigravity',
      source: 'cli',
      accountKey: 'work-key',
      accountEmail: 'work@gmail.com',
      planLabel: 'Pro',
      status: 'ok',
      updatedAt: new Date(nowMs - 60_000).toISOString(),
      localActive: true,
      windows: [
        { kind: 'session', label: 'Gemini 5-hour', usedPercent: 28, remainingPercent: 72, resetsAt: future5h },
        { kind: 'weekly', label: 'Gemini weekly', usedPercent: 18, remainingPercent: 82, resetsAt: futureWeekly }
      ]
    },
    {
      provider: 'antigravity',
      source: 'cli',
      accountKey: 'personal-key',
      accountEmail: 'personal@gmail.com',
      planLabel: 'Pro',
      status: 'ok',
      stale: false,
      rememberedLocal: true,
      rememberedAt: seen2hAgo,
      windows: [
        { kind: 'session', label: 'Gemini 5-hour', usedPercent: 60, remainingPercent: 40, resetsAt: future5h },
        { kind: 'weekly', label: 'Gemini weekly', usedPercent: 40, remainingPercent: 60, resetsAt: futureWeekly }
      ]
    },
    {
      provider: 'antigravity',
      source: 'rpc',
      accountKey: 'backup-key',
      accountEmail: 'backup@gmail.com',
      planLabel: 'Free',
      status: 'ok',
      stale: false,
      rememberedLocal: true,
      rememberedAt: seen5hAgo,
      windows: [
        { kind: 'session', label: 'Gemini 5-hour', usedPercent: 70, remainingPercent: 30, resetsAt: past5h },
        { kind: 'weekly', label: 'Gemini weekly', usedPercent: 25, remainingPercent: 75, resetsAt: futureWeekly },
        { kind: 'session', label: 'Claude/GPT 5-hour', usedPercent: 100, remainingPercent: 0, resetsAt: past5h },
        { kind: 'weekly', label: 'Claude/GPT weekly', usedPercent: 100, remainingPercent: 0, resetsAt: futureWeekly }
      ]
    }
  ];

  for (const showLimitUsed of [false, true]) {
    const dom = createDom();
    const view = createView(dom, { showLimitUsed });
    const group = view.renderLimitProviderGroup('antigravity', 'Antigravity', providers, '#4285F4');
    const rows = group.querySelectorAll('.limit-account-row');
    assert.equal(rows.length, 3);

    // 1. Active live row gets the checkmark badge with Antigravity copy and refresh button.
    const [activeRow, parkedFutureRow, parkedElapsedRow] = rows;
    assert.equal(activeRow.classList.contains('is-remembered-local'), false);
    const activeZone = activeRow.querySelector('.limit-account-active-zone');
    assert.ok(activeZone);
    assert.equal(activeZone.getAttribute('aria-label'), 'Currently signed in on this device');
    assert.equal(activeRow.querySelector('.limit-live-badge')?.textContent, '\u2713');
    assert.equal(activeRow.querySelector('.limit-account-active-popover')?.textContent, 'Currently signed in on this device');
    assert.ok(activeRow.querySelector('.limit-refresh-button'));
    assert.equal(activeRow.querySelector('.limit-remembered-badge'), null);

    // 2. Parked row before reset: cached badge, Last seen meta, no refresh button, live countdown.
    assert.equal(parkedFutureRow.classList.contains('is-remembered-local'), true);
    assert.equal(parkedFutureRow.querySelector('.limit-account-active-zone'), null);
    assert.equal(parkedFutureRow.querySelector('.limit-remembered-badge')?.textContent, 'Signed out · Cached');
    assert.match(parkedFutureRow.querySelector('.limit-meta')?.text || '', /^Last seen 2h ago · CLI$/);
    assert.equal(parkedFutureRow.querySelector('.limit-refresh-button'), null);
    assert.equal(parkedFutureRow.querySelector('.is-unverified-reset'), null);
    assert.match(parkedFutureRow.querySelector('.limit-reset')?.textContent || '', /^Reset /);

    // 3. Parked row after elapsed reset: Gemini 5h is unverified ready; Claude/GPT 5h stays weekly-blocked.
    assert.equal(parkedElapsedRow.classList.contains('is-remembered-local'), true);
    assert.match(parkedElapsedRow.querySelector('.limit-meta')?.text || '', /^Last seen 5h ago · RPC$/);
    assert.equal(parkedElapsedRow.querySelector('.limit-refresh-button'), null);
    const elapsedWindows = parkedElapsedRow.querySelectorAll('.limit-window');
    const [gemini5h, geminiWeekly, claude5h, claudeWeekly] = elapsedWindows;
    assert.equal(gemini5h.classList.contains('is-unverified-reset'), true);
    assert.equal(gemini5h.dataset.limitUnverifiedReset, 'true');
    assert.equal(gemini5h.querySelector('.limit-reset')?.textContent, 'Reset passed · Ready (unverified)');
    const expectedNote = showLimitUsed ? 'Last seen 70% used before reset' : 'Last seen 30% left before reset';
    assert.equal(gemini5h.title, '');
    assert.equal(gemini5h.tabIndex, 0);
    assert.equal(gemini5h.querySelector('.limit-detail-tooltip')?.text, expectedNote);
    assert.equal(gemini5h.getAttribute('aria-description'), expectedNote);
    assert.equal(geminiWeekly.classList.contains('is-unverified-reset'), false);
    assert.match(geminiWeekly.querySelector('.limit-reset')?.textContent || '', /^Reset /);
    assert.equal(claude5h.classList.contains('is-unverified-reset'), false);
    assert.equal(claude5h.dataset.limitRemainingPercent, '0');
    assert.equal(claudeWeekly.dataset.limitRemainingPercent, '0');
  }
});

test('accountControl falls back to Codex hint and antigravity homeWindow preserves unverified reset', () => {
  const dom = createDom();
  const control = createCodexAccountControl({
    document: dom.document,
    translate: (key) => key
  });
  const title = dom.document.createElement('span');
  const zone = control.render({ titleNode: title, active: true });
  assert.equal(zone.getAttribute('aria-label'), 'limits.codex.activeAccountHint');

  const unverified = {
    kind: 'session',
    label: 'Claude/GPT 5-hour',
    showMeter: true,
    usedPercent: 0,
    remainingPercent: 100,
    unverifiedReset: true
  };
  assert.equal(antigravityPresentation.homeWindow(unverified, { windows: [] }), unverified);
  assert.equal(antigravityPresentation.antigravityWeeklyBlockedWindow(unverified, [
    { kind: 'weekly', label: 'Claude/GPT weekly', showMeter: true, usedPercent: 100 }
  ]), unverified);
});

test('resetMotion never animates refill flash for unverified-reset windows', () => {
  const previous = { remainingPercent: 20, resetsAt: '2026-12-24T00:00:00.000Z' };
  const liveRefill = { remainingPercent: 100, resetsAt: '2026-12-24T05:00:00.000Z' };
  const unverified = { remainingPercent: 100, resetsAt: '2026-12-24T00:00:00.000Z', unverifiedReset: true };
  const unverifiedAdvanced = { remainingPercent: 100, resetsAt: '2026-12-24T05:00:00.000Z', unverifiedReset: true };

  assert.equal(limitResetMotion.shouldAnimateReset(previous, liveRefill), true);
  assert.equal(limitResetMotion.shouldAnimateReset(previous, unverified), false);
  assert.equal(limitResetMotion.shouldAnimateReset(previous, unverifiedAdvanced), false);
});

test('remembered view renders untimed weekly-blocked session as unverified-ready after weekly reset', () => {
  const pastWeekly = new Date(Date.now() - 60 * 60_000).toISOString();
  const note = 'You have hit your weekly limit, the 5-hour limit does not currently apply.';
  const provider = {
    provider: 'antigravity',
    source: 'cli',
    accountKey: 'untimed-blocked',
    accountEmail: 'blocked@gmail.com',
    status: 'ok',
    stale: false,
    rememberedLocal: true,
    rememberedAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
    windows: [
      {
        kind: 'session',
        label: 'Gemini 5-hour',
        usedPercent: null,
        remainingPercent: null,
        resetsAt: null,
        showMeter: false,
        resetDescription: note
      },
      {
        kind: 'weekly',
        label: 'Gemini weekly',
        usedPercent: 100,
        remainingPercent: 0,
        resetsAt: pastWeekly,
        showMeter: true
      }
    ]
  };
  const dom = createDom();
  const view = createView(dom);
  const rendered = view.renderProviderWindows(provider, '#4285F4');
  const [sessionNode, weeklyNode] = rendered.querySelectorAll('.limit-window');
  assert.equal(sessionNode.classList.contains('is-unverified-reset'), true);
  assert.equal(sessionNode.classList.contains('limit-window-note'), false);
  assert.equal(sessionNode.querySelector('.limit-reset')?.textContent, 'Reset passed · Ready (unverified)');
  assert.equal(sessionNode.querySelector('.limit-detail-tooltip')?.text, 'Last seen 0% left before reset');
  assert.equal(weeklyNode.classList.contains('is-unverified-reset'), true);
});

test('remembered age and Home unverified-reset text localize cleanly across non-English locales', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const tZh = (key, params) => translate('zh-CN', key, params);
  const nowMs = Date.parse('2026-12-24T05:00:00.000Z');
  const twoHoursAgo = new Date(nowMs - 2 * 3_600_000).toISOString();
  const justNow = new Date(nowMs - 10_000).toISOString();

  // formatRememberedAge returns localized relative age strings, never English "ago" / "just now".
  assert.equal(
    limitPresentationApi.formatRememberedAge({ rememberedAt: twoHoursAgo }, tZh, { nowMs }),
    '2 小时前'
  );
  assert.equal(
    limitPresentationApi.formatRememberedAge({ rememberedAt: justNow }, tZh, { nowMs }),
    '刚刚'
  );

  // windowsView uses localized age inside limits.remembered.lastSeen.
  const dom = createDom();
  const view = createLimitWindowsView({
    document: dom.document,
    t: tZh,
    settings: () => ({ showLimitUsed: false, showLimitSource: false }),
    currentLocale: () => 'zh-CN',
    presentation: limitPresentationApi,
    provenanceContext: () => ({ syncActive: false, localDeviceId: 'dev-1', devices: [] }),
    motion: limitResetMotion,
    tooltip: { hasOpened: () => false, markOpened() {}, release() {} },
    formatCompact: (v) => String(v),
    compactTokenThreshold: () => 1000,
    formatMoney: balanceDisplay.formatMoney,
    formatCompactMoney: balanceDisplay.formatCompactMoney,
    formatPercent: (v) => Number.isFinite(Number(v)) ? `${Math.round(Number(v))}%` : '--',
    formatDuration: limitPresentationApi.limitDurationText,
    formatLimitBoundary: limitPresentationApi.limitBoundaryText,
    limitFillPercent: limitDisplayMode.limitFillPercent,
    limitModeSuffix: limitDisplayMode.limitModeSuffix,
    optionalFiniteNumber: (value) => (value === null || value === undefined || value === '' ? null : (Number.isFinite(Number(value)) ? Number(value) : null)),
    colorWithAlpha: (color, alpha) => `rgba(0,0,0,${alpha})${color}`,
    applyBarScale: (fill, scale) => fill.style.setProperty('--bar-scale', String(scale)),
    creditsAmount: balanceDisplay.creditsAmount,
    creditsCurrency: balanceDisplay.creditsCurrency,
    creditsMeterPercent: balanceDisplay.creditsMeterPercent,
    isCreditsWindow: balanceDisplay.isCreditsWindow,
    spendWindow: balanceDisplay.spendWindow,
    limitWindowLabel: limitWindowLabels.limitWindowLabel,
    limitWindowText: limitWindowTextApi.limitWindowText,
    mimoAccountGroups: limitWindowLabels.mimoAccountGroups,
    mimoProductLabel: limitWindowLabels.mimoProductLabel,
    accountIdentity: accountIdentityApi,
    accountControl: createCodexAccountControl({ document: dom.document, translate: tZh }),
    codexAccounts: { matchesActive: () => false, switchTarget: () => null, canSwitchSystemAccount: () => false },
    hasMark: () => true,
    formatAgo: (ms) => `${Math.round(ms / 60000)}m ago`,
    openExternal: () => {},
    subscriptionApi,
    subscriptionText,
    currencyApi,
    formatCost: (v) => `$${Number(v).toFixed(2)}`,
    subscriptions: () => [],
    subscriptionAccounts: () => [],
    monthClientCosts: () => ({})
  });
  const meta = view.limitProviderMeta({
    provider: 'antigravity',
    status: 'ok',
    rememberedLocal: true,
    rememberedAt: new Date(Date.now() - 2 * 3_600_000).toISOString()
  });
  assert.equal(meta, '上次查看于 2 小时前');
  assert.doesNotMatch(meta, /ago|just now/);

  // Both Home reset label call sites in app.js pass translated unverifiedResetText.
  const appSource = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/app.js'), 'utf8');
  const fnStart = appSource.indexOf('function homeLimitResetText(');
  const fnEnd = appSource.indexOf('\nfunction renderHomeLimitModule()', fnStart);
  const fnSource = appSource.slice(fnStart, fnEnd);
  const ctx = {
    formatLimitBoundary: limitPresentationApi.limitBoundaryText,
    limitProviderPresentationApi: limitPresentationApi,
    t: tZh
  };
  vm.runInNewContext(`${fnSource}\nthis.homeLimitResetText = homeLimitResetText;`, ctx);
  const expected = tZh('limits.remembered.resetPassedReady');
  assert.deepEqual({ ...ctx.homeLimitResetText({ unverifiedReset: true, resetsAt: null }, nowMs) }, {
    text: expected,
    full: expected
  });
  assert.deepEqual({ ...ctx.homeLimitResetText({ unverifiedReset: true, resetsAt: '2026-12-24T00:00:00.000Z' }, nowMs) }, {
    text: expected,
    full: expected
  });

  const classicStart = appSource.indexOf('function renderClassicHomeLimits(');
  const classicEnd = appSource.indexOf('\nfunction homeNearBlackColor(', classicStart);
  const classicSource = appSource.slice(classicStart, classicEnd);
  assert.match(classicSource, /formatLimitBoundary\(window,\s*\{\s*unverifiedResetText:\s*t\('limits\.remembered\.resetPassedReady'\)\s*\}\)/);
});
