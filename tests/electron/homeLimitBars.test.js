'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { resettableSettingsDefaults } = require('../../src/electron/settings/defaults.mts');
const { normalizeViewPatch, readViewPreferences } = require('../../src/electron/settings/viewPreferences.mts');
const { desktopSettings } = require('../fixtures/desktopSettings');
const vm = require('node:vm');
const preferences = require('../../src/electron/renderer/homeModulePreferences');
const { limitFillPercent } = require('../../src/electron/renderer/limits/displayMode');
const { createLimitWindowsView } = require('../../src/electron/renderer/limits/windowsView');

function read(relativePath) {
  return fs.readFileSync(path.join(__dirname, '../..', relativePath), 'utf8');
}

function resolveHomeRows(providers, settings = {}) {
  const presentation = require('../../src/electron/renderer/limits/providerPresentation');
  const windowLabels = require('../../src/shared/limits/windowLabels');
  const view = createLimitWindowsView({
    presentation,
    ...windowLabels,
    accountIdentity: require('../../src/electron/renderer/accountIdentity'),
    settings: () => settings,
    t: (key) => key
  });
  const ids = [...new Set(providers.map((provider) => provider.provider))];
  const app = read('src/electron/renderer/app.js');
  const start = app.indexOf('function homeLimitRows()');
  const end = app.indexOf('function homeLimitWindowLabel(', start);
  return vm.runInNewContext(`${app.slice(start, end)}; homeLimitRows();`, {
    accountSlotLists: {},
    state: { stats: { limits: { providers } }, settings: { homeLimitAccountCount: 20, ...settings } },
    homeModulePreferencesApi: preferences,
    enabledLimitProviderSet: () => new Set(ids),
    hiddenHomeLimitProviderSet: () => new Set(),
    desktopLimitProviders: () => ids.map(id => ({ id, label: id })),
    desktopLimitRecords: () => providers,
    LIMIT_PROVIDERS: ids.map((id) => ({ id, label: id })),
    limitProviderOrderApi: require('../../src/electron/renderer/limits/providerOrder'),
    limitUsageItemsApi: require('../../src/shared/limits/usageItems'),
    homeOverviewApi: require('../../src/electron/renderer/homeOverview'),
    limitProviderPresentationApi: presentation,
    limitWindowsView: view,
    limitAccountTitle: view.limitAccountTitle,
    formatCompact: (value) => require('../../src/shared/compactTokens').formatCompactTokens(value, 'western', 'en'),
    ...windowLabels,
    clientColors: {},
    modelColors: {}
  });
}

test('Home resolves real plan labels without treating MiMo products as plans', () => {
  const rows = resolveHomeRows([
    { provider: 'mimo', status: 'ok', accountLabel: 'Desktop Membership', planLabel: '', windows: [{ kind: 'weekly', remainingPercent: 40 }] },
    { provider: 'mimo', status: 'ok', accountLabel: 'Console', planLabel: 'Pay-as-you-go', windows: [{ kind: 'weekly', remainingPercent: 50 }] }
  ]);
  assert.equal(rows.find((row) => row.name.endsWith('Desktop Membership')).plan, '');
  assert.equal(rows.find((row) => row.name.endsWith('Console')).plan, 'Pay-as-you-go');
  assert.equal(resolveHomeRows([
    { provider: 'mimo', status: 'ok', accountLabel: 'Desktop Membership', planLabel: 'Pro', windows: [{ kind: 'weekly', remainingPercent: 40 }] }
  ])[0].plan, 'Pro');
});

test('Home keeps Codex additional pools hidden while the legacy switch is still off', () => {
  const codex = { provider: 'codex', status: 'ok', accountLabel: 'Work', windows: [
    { kind: 'weekly', remainingPercent: 40 },
    { kind: 'weekly', label: 'GPT-5-Codex-Mini', additional: true, remainingPercent: 70 }
  ] };
  const labels = (settings) => resolveHomeRows([codex], settings)[0].windows.map((window) => Boolean(window.additional));
  assert.deepEqual(labels({}), [false, true]);
  assert.deepEqual(labels({ showCodexAdditionalLimits: false }), [false]);
});

test('Home uses account-row plan policies for grouped titles and adapter identities', () => {
  const window = { kind: 'weekly', remainingPercent: 40 };
  const rows = resolveHomeRows([
    ...['Coding Plan', 'Agent Plan Pro'].map((accountLabel) => ({ provider: 'volcengine', status: 'ok', accountLabel, windows: [window] })),
    ...['Work profile', 'Personal profile'].map((accountLabel) => ({ provider: 'opencode', status: 'ok', accountLabel, windows: [window] })),
    ...['newapi-account', 'sub2api'].map((adapterId) => ({ provider: 'thirdparty', status: 'ok', adapterId, planLabel: 'Account', windows: [window] }))
  ]);
  assert.deepEqual(rows.filter(row => row.providerId === 'volcengine').map(row => row.plan), ['Coding Plan', 'Agent Plan Pro']);
  for (const name of ['Work profile', 'Personal profile']) {
    assert.equal(rows.find((row) => row.name === name).plan, '');
  }
  const adapters = rows.filter((row) => row.providerId === 'thirdparty');
  assert.equal(adapters[0].plan, 'New API · Account');
  assert.equal(adapters[1].plan, 'Sub2API · Account');
  for (const [provider, accountLabel] of [['volcengine', 'Coding Plan'], ['opencode', 'Work profile']]) {
    const solo = resolveHomeRows([{ provider, status: 'ok', accountLabel, windows: [window] }])[0];
    assert.equal(solo.name, provider);
    assert.equal(solo.plan, accountLabel, 'a solo provider title still needs its plan/profile label');
  }
});

test('Home shares Limits status and stale-plan semantics for retained quota windows', () => {
  const window = { kind: 'weekly', remainingPercent: 40 };
  for (const [status, stale, expected] of [
    ['unauthorized', false, 'Sign in again'],
    ['unavailable', false, 'Unavailable'],
    ['unavailable', true, 'Plus'],
    ['ok', false, 'Plus']
  ]) {
    assert.equal(resolveHomeRows([
      { provider: 'codex', status, stale, accountLabel: 'Plus', windows: [window] }
    ])[0].plan, expected);
  }
  assert.equal(resolveHomeRows([
    { provider: 'zed', status: 'ok', planLabel: 'Zed Student', windows: [window] }
  ])[0].plan, 'Student');
});

test('Home grouped legacy OpenCode profiles retain explicit plan labels', () => {
  for (const planLabel of ['Zen', 'Go', ' Zen ']) {
    const rows = resolveHomeRows([
      { provider: 'opencode', status: 'ok', accountLabel: 'Work profile', planLabel, windows: [{ kind: 'weekly', remainingPercent: 40 }] },
      { provider: 'opencode', status: 'ok', accountLabel: 'Personal profile', windows: [{ kind: 'weekly', remainingPercent: 60 }] }
    ]);
    assert.equal(rows[0].name, 'Work profile');
    assert.equal(rows[0].plan, planLabel.trim());
    assert.equal(rows[1].plan, '');
    for (const homeLimitDisplayMode of ['rows']) {
      const metric = renderHomeWindow(rows[0].windows[0], { homeLimitDisplayMode }, rows[0].plan);
      assert.equal(metric.accountHead.children[2].textContent, planLabel.trim());
    }
  }
});

test('Home legacy OpenCode groups retain recovery status for non-stale errors', () => {
  const emptyError = resolveHomeRows([
    { provider: 'opencode', status: 'unauthorized', accountLabel: 'Legacy failed', windows: [] },
    { provider: 'opencode', status: 'ok', accountLabel: 'Personal profile', windows: [{ kind: 'weekly', remainingPercent: 60 }] }
  ]);
  assert.equal(emptyError.length, 1, 'normal failed probes without quotas stay absent from Home');
  assert.equal(emptyError[0].name, 'Personal profile');
  for (const [status, recovery] of [['unauthorized', 'Sign in again'], ['unavailable', 'Unavailable']]) {
    for (const stale of [true, false]) {
      for (const planLabel of ['', 'Zen']) {
        const windows = [{ kind: 'weekly', remainingPercent: 40 }];
        const rows = resolveHomeRows([
          { provider: 'opencode', status, stale, accountName: '', accountLabel: 'Legacy failed', planLabel, windows },
          { provider: 'opencode', status: 'ok', accountLabel: 'Personal profile', windows }
        ]);
        const plan = stale ? planLabel : recovery;
        assert.equal(rows[0].plan, plan);
        for (const homeLimitDisplayMode of ['rows']) {
          const head = renderHomeWindow(windows[0], { homeLimitDisplayMode }, rows[0].plan).accountHead;
          if (plan) assert.equal(head.children[2].textContent, plan);
          else assert.equal(head.children.length, 2);
        }
      }
    }
  }
});

test('Home Cursor plans never expose email identities with masking enabled or disabled', () => {
  const window = { kind: 'monthly', remainingPercent: 40 };
  for (const homeLimitDisplayMode of ['rows']) {
    for (const maskLimitAccountEmails of [true, false]) {
      const settings = { homeLimitDisplayMode, maskLimitAccountEmails };
      const rows = resolveHomeRows(['alice@example.com', 'bob@example.com'].map((email) => ({
        provider: 'cursor', status: 'ok', accountEmail: email, accountLabel: email, planLabel: '', windows: [window]
      })), settings);
      assert.equal(rows[0].plan, '');
      assert.equal(rows[1].plan, '');
      assert.equal(rows[0].name, maskLimitAccountEmails ? 'a***e@example.com' : 'alice@example.com');
      const metric = renderHomeWindow(window, settings, rows[0].plan);
      assert.equal(metric.accountHead.children.length, 2, 'no email-bearing plan node or hover title');
    }
  }
  for (const [accountLabel, planLabel, expected] of [
    ['alice@example.com', 'Pro', 'Pro'],
    ['Pro', '', 'Pro'],
    ['legacy@example.com', '', '']
  ]) {
    assert.equal(resolveHomeRows([
      { provider: 'cursor', status: 'ok', accountLabel, planLabel, windows: [window] }
    ], { maskLimitAccountEmails: true })[0].plan, expected);
  }
});

test('Home OpenRouter credits-only success does not repeat grouped profile names as plans', async () => {
  const { fetchOpenRouterLimits } = require('../../src/shared/providers/openrouter/limits');
  const providers = await fetchOpenRouterLimits({
    openrouterProfiles: { Work: { apiKey: 'test-work' }, Personal: { apiKey: 'test-personal' } }
  }, {
    env: {},
    fetch: async (url) => url.endsWith('/key')
      ? { ok: false, status: 503 }
      : { ok: true, json: async () => ({ data: { total_credits: 100, total_usage: 20 } }) }
  });
  for (const provider of providers) {
    assert.equal(provider.status, 'ok');
    assert.equal(provider.planLabel, '');
    assert.equal(provider.windows[0].metric, 'credits');
  }
  const rows = resolveHomeRows(providers);
  assert.deepEqual(rows.map((row) => [row.name, row.plan]), [['Work', ''], ['Personal', '']]);
  for (const homeLimitDisplayMode of ['rows']) {
    const head = renderHomeWindow(rows[0].windows[0], { homeLimitDisplayMode }, rows[0].plan).accountHead;
    assert.equal(head.children.length, 2);
  }
  const solo = resolveHomeRows([providers[0]])[0];
  assert.equal(solo.name, 'openrouter');
  assert.equal(solo.plan, 'Work');
});

function renderHomeWindows(windows, settings = {}, plan = '', providerId = '', locale = 'en', nowMs = Date.parse('2026-10-06T08:00:00Z'), rowExtra = {}) {
  class Element {
    constructor() {
      this.dataset = {};
      this.children = [];
      this.style = { setProperty(name, value) { this[name] = value; } };
      this.attributes = {};
      this.classList = {
        values: new Set(),
        add(name) { this.values.add(name); },
        remove(name) { this.values.delete(name); },
        toggle(name, on) { if (on) this.values.add(name); else this.values.delete(name); },
        contains(name) { return this.values.has(name); }
      };
      this.listeners = {};
    }
    append(...children) { this.children.push(...children); }
    setAttribute(name, value) { this.attributes[name] = value; }
    removeAttribute(name) { delete this.attributes[name]; if (name === 'tabindex') delete this.tabIndex; }
    addEventListener(name, handler) { (this.listeners[name] ||= []).push(handler); }
    querySelector() { return null; }
  }
  const document = { createElement: () => new Element() };
  const module = new Element();
  const body = new Element();
  const app = read('src/electron/renderer/app.js');
  const start = app.indexOf('function homeLimitWindowLabel(');
  const end = app.indexOf('function renderHomeModelModule(', start);
  // The production reading formatter, so a test can verify its output.
  const formatter = app.match(/function formatHomeLimitWindowValue\([\s\S]*?\n}\n/)?.[0] || '';
  const context = {
    document,
    state: { settings },
    homeModulePreferencesApi: preferences,
    homeModuleShell: () => ({ module, body }),
    homeLimitRows: () => [{ name: providerId || 'Claude', providerId, plan, color: '#d97757', windows, ...rowExtra }],
    applyHomeListMark() {},
    iconKindFor: () => 'claude',
    isCreditsWindow: (window) => window.metric === 'credits',
    limitFillPercent,
    optionalFiniteNumber: (value) => value == null || !Number.isFinite(Number(value)) ? null : Number(value),
    limitWindowsView: createLimitWindowsView({
      document,
      colorWithAlpha: (color, alpha) => `${color}/${alpha}`,
      applyBarScale: (fill, scale) => fill.style.setProperty('--bar-scale', String(scale))
    }),
    t: (key, params) => require('../../src/electron/renderer/i18n').translate(locale, key, params),
    formatLimitBoundary: () => 'Reset 4h',
    formatPercent: (value) => `${value}%`,
    formatCompactMoney: (value) => `$${value}`,
    currentLocale: () => locale,
    homeOverviewApi: require('../../src/electron/renderer/homeOverview'),
    limitProviderPresentationApi: require('../../src/electron/renderer/limits/providerPresentation'),
    Date: { now: () => nowMs }
  };
  vm.runInNewContext(`${formatter}; ${app.slice(start, end)}; renderHomeLimitModule();`, context);
  return body.children[0].children[1].children.map((metric) => {
    metric.accountHead = body.children[0].children[0];
    metric.legend = body.children.find((child) => child.className === 'home-limit-pace-legend') || null;
    return metric;
  });
}

// A Home window row: label, optional meter track, reading, reset — in order.
function homeRowParts(metric) {
  const byClass = (name) => metric.children.find((child) => String(child.className).split(' ').includes(name)) || null;
  return {
    label: metric.children[0],
    track: byClass('home-limit-track'),
    reading: byClass('home-limit-window-value') || byClass('home-list-value'),
    value: byClass('home-limit-window-value')?.children[0] || byClass('home-list-value'),
    reset: byClass('home-limit-reset')
  };
}

function renderHomeWindow(window, settings = {}, plan = '') {
  return renderHomeWindows([window], settings, plan)[0];
}

test('Home lists every Antigravity model-group window under its group and period', () => {
  const { limitUsageItemId } = require('../../src/shared/limits/usageItems');
  const windows = [
    { kind: 'session', label: 'Gemini 5-hour', usedPercent: 25, resetDescription: '4h' },
    { kind: 'weekly', label: 'Gemini weekly', usedPercent: 90, resetDescription: '6d' },
    { kind: 'session', label: 'Claude/GPT 5-hour', usedPercent: 40 },
    { kind: 'weekly', label: 'Claude/GPT weekly', usedPercent: 30 }
  ];
  const hiddenGroup = windows.slice(2).map((window) => limitUsageItemId(window, 'antigravity'));
  const { translate, MESSAGES } = require('../../src/electron/renderer/i18n');
  for (const homeLimitDisplayMode of ['rows']) {
    for (const locale of Object.keys(MESSAGES)) {
      for (const hidden of [false, true]) {
        const settings = { homeLimitDisplayMode, limitProviderHiddenItems: hidden ? { antigravity: hiddenGroup } : {} };
        const rows = resolveHomeRows([{ provider: 'antigravity', status: 'ok', windows: hidden ? windows : windows.slice(0, 2) }], settings);
        assert.deepEqual(rows[0].windows.map((window) => window.label), ['Gemini 5-hour', 'Gemini weekly']);
        const metrics = renderHomeWindows(rows[0].windows, settings, '', 'antigravity', locale);
        assert.deepEqual(metrics.map((metric) => homeRowParts(metric).label.textContent), ['Gemini 5-hour', 'Gemini Weekly']);
        assert.deepEqual(metrics.map((metric) => homeRowParts(metric).reset.textContent), [
          translate(locale, 'home.reset', { value: '4h' }),
          translate(locale, 'home.reset', { value: '6d' })
        ], 'reset text stays translated without repeating the period');
      }
    }
  }
  const allRows = resolveHomeRows([{ provider: 'antigravity', status: 'ok', windows }]);
  assert.deepEqual(allRows[0].windows.map((window) => window.label), windows.map((window) => window.label));
  const allMetrics = renderHomeWindows(allRows[0].windows, {}, '', 'antigravity');
  assert.deepEqual(allMetrics.map((metric) => homeRowParts(metric).label.textContent),
    ['Gemini 5-hour', 'Gemini Weekly', 'Claude/GPT 5-hour', 'Claude/GPT Weekly']);
  assert.deepEqual(allMetrics.map((metric) => homeRowParts(metric).reset?.textContent ?? null), ['Reset 4h', 'Reset 6d', null, null],
    'a window without reset information draws no reset cell');
  const legacy = resolveHomeRows([{ provider: 'antigravity', status: 'ok', windows: [
    { kind: 'weekly', label: 'Gemini Pro', usedPercent: 10 },
    { kind: 'weekly', label: 'Claude', usedPercent: 20 },
    { kind: 'weekly', label: 'Gemini Flash', usedPercent: null, showMeter: false }
  ] }]);
  assert.deepEqual(renderHomeWindows(legacy[0].windows, {}, '', 'antigravity').map((metric) => homeRowParts(metric).label.textContent),
    ['Gemini Pro', 'Claude'], 'legacy pools keep their own names and an unmeasured pool stays hidden');
});

test('Home Antigravity preserves lone-window labels and omits missing or hidden usage', () => {
  const { limitUsageItemId } = require('../../src/shared/limits/usageItems');
  const session = { kind: 'session', label: 'Gemini 5-hour', remainingPercent: 75 };
  const weekly = { kind: 'weekly', label: 'Gemini weekly', remainingPercent: 50 };
  for (const window of [session, weekly]) {
    const other = window === session ? weekly : session;
    const missing = { ...other, remainingPercent: null, usedPercent: null };
    for (const homeLimitDisplayMode of ['rows']) {
      for (const [windows, settings] of [
        [[window], {}],
        [[missing, window], {}],
        [[other, window], { limitProviderHiddenItems: { antigravity: [limitUsageItemId(other, 'antigravity')] } }]
      ]) {
        const rows = resolveHomeRows([{ provider: 'antigravity', status: 'ok', windows }], settings);
        assert.equal(rows[0].windows.length, 1);
        const metrics = renderHomeWindows(rows[0].windows, { ...settings, homeLimitDisplayMode }, '', 'antigravity');
        assert.equal(homeRowParts(metrics[0]).label.textContent, window === session ? 'Gemini 5-hour' : 'Gemini Weekly', 'period does not depend on reset data');
        assert.ok(homeRowParts(metrics[0]).track);
      }
    }
  }
  for (const windows of [undefined, [], [{ kind: 'session', label: 'Gemini 5-hour' }]]) {
    assert.deepEqual(resolveHomeRows([{ provider: 'antigravity', status: 'unavailable', windows }]), []);
  }
  const settings = { limitProviderHiddenItems: { antigravity: [session, weekly].map((window) => limitUsageItemId(window, 'antigravity')) } };
  assert.deepEqual(resolveHomeRows([{ provider: 'antigravity', status: 'ok', windows: [session, weekly] }], settings), []);
});

test('Home shows the plan on the account heading in both modes and omits unknown plans', () => {
  for (const homeLimitDisplayMode of ['rows']) {
    const known = renderHomeWindow({ remainingPercent: 88 }, { homeLimitDisplayMode }, 'Pro 200');
    assert.equal(known.accountHead.children[2].className, 'home-limit-plan');
    assert.equal(known.accountHead.children[2].textContent, 'Pro 200');
    assert.equal(known.accountHead.children[2].attributes['aria-label'], 'Pro 200');
    const unknown = renderHomeWindow({ remainingPercent: 88 }, { homeLimitDisplayMode });
    assert.equal(unknown.accountHead.children.length, 2);
  }
});

test('Home quota readings share warning thresholds across layouts and vendor colours', () => {
  for (const homeLimitDisplayMode of ['rows', 'text', 'bars']) {
    for (const homeVendorColors of [false, true]) {
      for (const showHomeLimitBars of [false, true]) {
        for (const remainingPercent of [49, 20, 19, 1, 0, null]) {
          const settings = { homeLimitDisplayMode, homeVendorColors, showHomeLimitBars };
          const metric = renderHomeWindow({ remainingPercent }, settings);
          const { value, track } = homeRowParts(metric);
          const reading = value || metric.children[0].children[1];
          const exhausted = showHomeLimitBars && remainingPercent === 0;
          const low = showHomeLimitBars && remainingPercent != null && remainingPercent > 0 && remainingPercent < 20;
          const scenario = JSON.stringify({ ...settings, remainingPercent });
          assert.equal(reading.classList.contains('home-limit-value-critical'), exhausted, scenario);
          assert.equal(reading.classList.contains('home-limit-value-low'), low, scenario);
          assert.equal(reading.style['--home-limit-accent'], undefined, scenario);
          assert.equal(metric.classList.contains('is-exhausted'), exhausted, scenario);
          assert.equal(metric.classList.contains('is-low'), low, scenario);
          if (track) {
            assert.equal(track.style['--home-limit-bar'], homeVendorColors ? '#d97757' : undefined, scenario);
            assert.equal(track.style['--home-limit-tail'], homeVendorColors ? '#d97757' : undefined, scenario);
          }
          if (homeLimitDisplayMode === 'bars' && remainingPercent != null) {
            const meter = metric.children.find((child) => child.className === 'limit-meter');
            assert.equal(meter.children[0].style.background, '#d97757', scenario);
          }
        }
      }
    }
  }
});

test('Home rows put each window on one row of label, reset, meter and reading; text and bars keep the classic layouts', () => {
  const window = { remainingPercent: 88, showMeter: true, resetsAt: '2026-10-06T12:00:00Z' };
  for (const mode of [undefined, 'invalid', 'default']) {
    assert.ok(homeRowParts(renderHomeWindow(window, { homeLimitDisplayMode: mode })).track, 'rows are the default layout');
  }
  // The classic layouts: the reading beside the label, then the meter (bars only), then the reset.
  const text = renderHomeWindow(window, { homeLimitDisplayMode: 'text' });
  assert.deepEqual(text.children.map((child) => child.className), ['home-limit-window-line', 'home-limit-reset']);
  assert.equal(text.children[1].textContent, 'Reset 4h');
  const bars = renderHomeWindow(window, { homeLimitDisplayMode: 'bars' });
  assert.deepEqual(bars.children.map((child) => child.className), ['home-limit-window-line', 'limit-meter', 'home-limit-reset']);
  assert.deepEqual(bars.children[0].children.map((child) => child.className), ['home-limit-window-label', 'home-list-value']);
  const metric = renderHomeWindow(window, { homeLimitDisplayMode: 'rows' });
  assert.deepEqual(metric.children.map((child) => child.className), ['home-limit-window-label', 'home-limit-reset', 'home-limit-track', 'home-list-value'],
    'the reset sits beside the name');
  const track = metric.children[2];
  assert.equal(track.style['--home-limit-fill'], '88%');
  assert.equal(track.attributes['data-limit-fill'], '88');
  assert.deepEqual(track.children.map((child) => child.className), ['home-limit-meter', 'home-limit-tip']);
  assert.deepEqual(track.children[0].children.map((child) => child.className), ['home-limit-ghost', 'home-limit-fill']);
  assert.equal(track.children[0].attributes['aria-hidden'], 'true');
  assert.equal(track.classList.contains('has-pace'), false, 'no pace notch without a window length');
  assert.equal(metric.children[1].textContent, '4h 0m', 'the reset is a countdown');
  assert.equal(metric.children[1].attributes['aria-label'], 'Reset 4h', 'the full boundary stays the accessible name');
  assert.equal(metric.children[1].attributes.role, 'img', 'a span needs a role to carry that name');
  assert.equal(metric.legend, null, 'Home never adds a standing pace caption');
  assert.equal(homeRowParts(metric).track.attributes['aria-description'], undefined, 'no pace description without a tick');
  const expiry = renderHomeWindow({ ...window, boundaryKind: 'expiry' }, { homeLimitDisplayMode: 'rows' });
  assert.equal(homeRowParts(expiry).reset.textContent, '4h 0m', 'an expiry counts down like a reset on Home');
  assert.equal(homeRowParts(expiry).reset.attributes['aria-label'], 'Reset 4h', 'its own wording stays the accessible name');
});

test('Home pace explanation is translated in every locale', () => {
  const { MESSAGES } = require('../../src/electron/renderer/i18n');
  for (const [locale, messages] of Object.entries(MESSAGES)) {
    for (const key of ['home.limitPace.remaining', 'home.limitPace.used']) assert.ok(messages[key], `${locale}: ${key}`);
  }
});

test('Home bars mark where an even pace through the window would be', () => {
  const nowMs = Date.parse('2026-10-06T08:00:00Z');
  const fiveHour = { kind: 'session', remainingPercent: 10, windowMinutes: 300, resetsAt: '2026-10-06T09:00:00Z' };
  const { translate } = require('../../src/electron/renderer/i18n');
  for (const [showLimitUsed, position, key] of [
    [false, '20%', 'home.limitPace.remaining'],
    [true, '80%', 'home.limitPace.used']
  ]) {
    const metric = renderHomeWindows([fiveHour], { homeLimitDisplayMode: 'rows', showLimitUsed }, '', '', 'en', nowMs)[0];
    const { track } = homeRowParts(metric);
    assert.ok(track.classList.contains('has-pace'));
    assert.equal(track.style['--home-limit-pace'], position, 'the notch is cut where an even pace would be');
    const tick = track.children[2];
    assert.equal(tick.className, 'home-limit-pace');
    assert.equal(tick.attributes['aria-hidden'], 'true');
    assert.equal(homeRowParts(metric).track.attributes['aria-description'], translate('en', key), 'the bar describes the tick to assistive tech');
    assert.equal(metric.legend, null, 'no standing caption under the card');
  }
  for (const [window, settings] of [
    [fiveHour, { homeLimitDisplayMode: 'text' }],
    [fiveHour, { homeLimitDisplayMode: 'bars' }],
    [{ ...fiveHour, boundaryKind: 'expiry' }, { homeLimitDisplayMode: 'rows' }],
    [{ ...fiveHour, windowMinutes: undefined }, { homeLimitDisplayMode: 'rows' }],
    [{ ...fiveHour, metric: 'credits', remaining: 4 }, { homeLimitDisplayMode: 'rows' }],
    [{ ...fiveHour, value: '$4' }, { homeLimitDisplayMode: 'rows' }]
  ]) {
    const metric = renderHomeWindows([window], settings, '', '', 'en', nowMs)[0];
    const { track } = homeRowParts(metric);
    assert.ok(!track || !track.classList.contains('has-pace'), 'no notch without a meter, a rolling length, or for fixed amounts');
    assert.equal(metric.legend, null);
  }
});

test('Home shows a weekly-blocked Antigravity five-hour lane as exhausted with its reset and pace', () => {
  const note = 'You have hit your weekly limit, the 5-hour limit does not currently apply.';
  const nowMs = Date.parse('2026-10-06T08:00:00Z');
  const rows = resolveHomeRows([{
    provider: 'antigravity',
    status: 'ok',
    windows: [
      { kind: 'session', label: 'Claude/GPT 5-hour', usedPercent: null, showMeter: false, windowMinutes: 300,
        resetsAt: '2026-10-06T12:00:00Z', resetDescription: note },
      { kind: 'weekly', label: 'Claude/GPT weekly', usedPercent: 100, windowMinutes: 10080,
        resetsAt: '2026-10-11T00:00:00Z' }
    ]
  }]);
  const blocked = rows[0].windows.find((window) => window.label === 'Claude/GPT 5-hour');
  assert.equal(blocked.remainingPercent, 0);
  const { track, reset, value } = homeRowParts(
    renderHomeWindows([blocked], { homeLimitDisplayMode: 'rows' }, '', 'antigravity', 'en', nowMs)[0]
  );
  assert.equal(track.attributes['data-limit-fill'], '0', 'the blocked lane keeps its empty meter');
  assert.equal(track.classList.contains('has-pace'), true, 'a timed lane keeps its even-pace mark');
  assert.equal(track.style['--home-limit-pace'], '80%');
  assert.equal(track.children[2].className, 'home-limit-pace');
  assert.equal(value.textContent, '0%', 'the exhausted reading stays visible');
  assert.equal(reset.textContent, '4h 0m', 'the blocked lane keeps its own reset countdown');
  assert.equal(reset.attributes['aria-label'], 'Reset 4h');
});

test('Home shows spare Codex and Claude resets beside the account name', () => {
  const windows = [{ kind: 'weekly', remainingPercent: 40 }];
  for (const provider of ['codex', 'claude']) {
    const record = { provider, status: 'ok', windows, resetCredits: { availableCount: 2, nextExpiresAt: null } };
    assert.equal(resolveHomeRows([record])[0].resetCount, 2);
    assert.equal(resolveHomeRows([{ ...record, resetCredits: { availableCount: 0, nextExpiresAt: null } }])[0].resetCount, undefined);
    assert.equal(resolveHomeRows([record], { limitProviderHiddenItems: { [provider]: ['resets'] } })[0].resetCount, undefined,
      'hiding the Resets usage item hides the count on Home too');
  }
  const { translate } = require('../../src/electron/renderer/i18n');
  for (const homeLimitDisplayMode of ['rows']) {
    const head = renderHomeWindows(windows, { homeLimitDisplayMode }, 'Max', 'claude', 'zh-TW', undefined, { resetCount: 2 })[0].accountHead;
    assert.equal(head.children[1].className, 'home-limit-account-title');
    const [name, resets] = head.children[1].children;
    assert.equal(name.textContent, 'claude');
    assert.equal(resets.className, 'home-limit-resets');
    assert.equal(resets.attributes['aria-label'], translate('zh-TW', 'home.limitResets', { count: 2 }), 'the full phrase stays the accessible name');
    assert.deepEqual(resets.children.map((child) => child.className), ['home-limit-resets-icon', 'home-limit-resets-count']);
    assert.equal(resets.children[1].textContent, '2');
    assert.equal(resets.children[0].attributes['aria-hidden'], 'true');
    assert.equal(head.children[2].className, 'home-limit-plan', 'the plan keeps its place');
  }
  const { MESSAGES } = require('../../src/electron/renderer/i18n');
  for (const [locale, messages] of Object.entries(MESSAGES)) assert.match(messages['home.limitResets'], /\{count\}/, locale);
});

test('Home dims untouched windows and names a second window of the same period', () => {
  const metrics = renderHomeWindows([
    { kind: 'weekly', label: '', remainingPercent: 100 },
    { kind: 'weekly', label: 'Fable', remainingPercent: 60 },
    { kind: 'session', label: '5-hour', remainingPercent: 40 },
    { kind: 'billing', metric: 'credits', remaining: 4, remainingPercent: 100 }
  ], { homeLimitDisplayMode: 'rows' }, '', 'claude');
  assert.deepEqual(metrics.map((metric) => homeRowParts(metric).label.textContent), ['Weekly', 'Fable Weekly', 'Session', 'Billing']);
  assert.deepEqual(metrics.map((metric) => metric.classList.contains('is-untouched')), [true, false, false, false]);
  assert.equal(renderHomeWindows([{ kind: 'weekly', label: 'Fable', remainingPercent: 60 }], {}, '', 'claude')
    .map((metric) => homeRowParts(metric).label.textContent)[0], 'Weekly', 'a lone window keeps the plain period');
});

test('Home keeps DeepRelay allowance names that already state their period', () => {
  const metrics = renderHomeWindows([
    { kind: 'billing', limitId: 'deeprelay-monthly-input', label: 'Monthly Input', remainingPercent: 100 },
    { kind: 'billing', limitId: 'deeprelay-monthly-output', label: 'Monthly Output', remainingPercent: 100 },
    { kind: 'weekly', limitId: 'deeprelay-weekly-input', label: 'Weekly Input', remainingPercent: 100 },
    { kind: 'weekly', limitId: 'deeprelay-weekly-output', label: 'Weekly Output', remainingPercent: 100 },
    { kind: 'billing', limitId: 'deeprelay-usage-backstop', label: 'Usage backstop', remainingPercent: 100 },
    { kind: 'billing', limitId: 'deeprelay-web-searches', label: 'Web searches', remainingPercent: 100 }
  ], { homeLimitDisplayMode: 'rows' }, 'Plus', 'deeprelay');
  assert.deepEqual(
    metrics.map((metric) => homeRowParts(metric).label.textContent),
    ['Monthly Input', 'Monthly Output', 'Weekly Input', 'Weekly Output', 'Usage backstop', 'Web searches']
  );
});

test('Home shows DeepRelay unlimited usage and keeps its reset without a meter', () => {
  const rows = resolveHomeRows([
    {
      provider: 'deeprelay',
      status: 'ok',
      planLabel: 'Plus',
      windows: [
        { kind: 'billing', limitId: 'deeprelay-monthly-input', label: 'Monthly Input', detail: 'Unlimited', used: 12000, showMeter: false, remainingPercent: null, resetsAt: '2026-12-31T00:00:00.000Z' },
        { kind: 'billing', limitId: 'deeprelay-monthly-output', label: 'Monthly Output', detail: 'Unlimited', used: 0, showMeter: false, remainingPercent: null, resetsAt: '2026-12-31T00:00:00.000Z' }
      ]
    }
  ]);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].windows.map((window) => window.value), [
    'Unlimited · 12K used',
    'Unlimited · 0 used'
  ]);
  assert.equal(rows[0].windows[0].showMeter, false);
  assert.equal(rows[0].windows[0].remainingPercent, null);
  assert.equal(rows[0].windows[0].resetsAt, '2026-12-31T00:00:00.000Z');
  const metrics = renderHomeWindows(rows[0].windows, { homeLimitDisplayMode: 'rows' }, rows[0].plan, 'deeprelay');
  assert.equal(homeRowParts(metrics[0]).track, null);
  assert.equal(homeRowParts(metrics[0]).value.textContent, 'Unlimited · 12K used');
  assert.equal(homeRowParts(metrics[0]).reset.textContent, '85d 16h');
  assert.equal(homeRowParts(metrics[0]).reset.attributes['aria-label'], 'Reset 4h');
});

test('Home meters flip percentage usage but retain remaining money and fixed values', () => {
  for (const [window, expected] of [
    [{ remainingPercent: 88 }, '12%'],
    [{ remainingPercent: 40, metric: 'credits', remaining: 4 }, '40%'],
    [{ remainingPercent: 40, value: '$4' }, '40%'],
    [{ remainingPercent: 0 }, '100%'],
    [{ remainingPercent: 100 }, '0%']
  ]) {
    const metric = renderHomeWindow(window, { homeLimitDisplayMode: 'rows', showLimitUsed: true });
    assert.equal(homeRowParts(metric).track.style['--home-limit-fill'], expected);
  }
});

test('Home bars do not invent percentages for unknown, unlimited or non-meter windows', () => {
  for (const window of [
    { remainingPercent: null }, { remainingPercent: NaN },
    { remainingPercent: null, metric: 'credits', remaining: 4 },
    { remainingPercent: null, detail: 'unlimited' },
    { remainingPercent: null, planStatus: 'expired', showMeter: false },
    { remainingPercent: 80, showMeter: false }
  ]) {
    assert.equal(homeRowParts(renderHomeWindow(window, { homeLimitDisplayMode: 'rows' })).track, null);
  }
  const empty = renderHomeWindow({ remainingPercent: 0 }, { homeLimitDisplayMode: 'rows' });
  assert.equal(homeRowParts(empty).track.style['--home-limit-fill'], '0%');
});

test('Home display mode persists separately from low-limit highlighting and is translated', () => {
  const app = read('src/electron/renderer/app.js');
  assert.equal(desktopSettings().homeLimitDisplayMode, 'default');
  assert.equal(readViewPreferences({ homeLimitDisplayMode: 'text' }, desktopSettings()).preferences.homeLimitDisplayMode, 'default');
  assert.equal(normalizeViewPatch({ homeLimitDisplayMode: 'text' }, desktopSettings()).homeLimitDisplayMode, 'text');
  assert.match(app, /saveSettings\(\{ homeLimitDisplayMode: displayInput\.value \}\)/);
  // The select stores `default` itself, so picking it keeps following the recommendation.
  assert.match(app, /const storedDisplayMode = homeModulePreferencesApi\.normalizeHomeLimitDisplayMode\(state\.settings\?\.homeLimitDisplayMode\);\s*\/\/[^\n]*\n\s*displayInput\.value = storedDisplayMode === 'rows' \? 'default' : storedDisplayMode;/);
  assert.match(app, /for \(const mode of \['default', 'text', 'bars'\]\)/);
  for (const mode of ['rows', 'text', 'bars', 'default']) assert.equal(preferences.normalizeHomeLimitDisplayMode(mode), mode);
  assert.equal(preferences.normalizeHomeLimitDisplayMode('invalid'), 'default');
  assert.equal(preferences.normalizeHomeLimitDisplayMode(undefined), 'default');
  // `default` shows the recommended layout; a picked layout is shown as picked.
  assert.equal(preferences.resolveHomeLimitDisplayMode('default'), 'rows');
  assert.equal(preferences.resolveHomeLimitDisplayMode(undefined), 'rows');
  assert.equal(preferences.resolveHomeLimitDisplayMode('rows'), 'rows');
  assert.equal(preferences.resolveHomeLimitDisplayMode('text'), 'text');
  assert.equal(preferences.resolveHomeLimitDisplayMode('bars'), 'bars');
  const { MESSAGES } = require('../../src/electron/renderer/i18n');
  for (const messages of Object.values(MESSAGES)) {
    for (const suffix of ['', '.default', '.text', '.bars']) assert.ok(messages[`settings.home.limitDisplayMode${suffix}`]);
  }
});

test('Home low-limit indicators and vendor colours persist through the settings boundary', () => {
  const app = read('src/electron/renderer/app.js');

  assert.equal(desktopSettings().homeVendorColors, false);
  assert.equal(readViewPreferences({ homeVendorColors: 'yes' }, desktopSettings()).preferences.homeVendorColors, true);
  assert.equal(normalizeViewPatch({ homeVendorColors: 'on' }, desktopSettings()).homeVendorColors, true);
  assert.equal(resettableSettingsDefaults(desktopSettings()).homeVendorColors, false);
  assert.match(app, /vendorColorsInput\.checked = homeVendorColorsEnabled\(\)/);
  assert.match(app, /saveSettings\(\{ homeVendorColors: vendorColorsInput\.checked \}\)/);
  assert.match(app, /addRenderedSettingReset\(vendorColors, vendorColorsText, vendorColorsTitle, 'homeVendorColors'\)/);
  const { MESSAGES } = require('../../src/electron/renderer/i18n');
  for (const messages of Object.values(MESSAGES)) {
    assert.ok(messages['settings.home.vendorColors']);
  }

  assert.equal(desktopSettings().showHomeLimitBars, false);
  assert.equal(readViewPreferences({ showHomeLimitBars: '1' }, desktopSettings()).preferences.showHomeLimitBars, true);
  assert.equal(normalizeViewPatch({ showHomeLimitBars: 'true' }, desktopSettings()).showHomeLimitBars, true);
  assert.match(app, /statusInput\.checked = state\.settings\?\.showHomeLimitBars === true/);
  assert.match(app, /saveSettings\(\{ showHomeLimitBars: statusInput\.checked \}\)/);
});

test('Home highlights only low and critical remaining limits', () => {
  const css = read('src/electron/renderer/styles.css');

  // The classic bars keep the shared Limits meter, which the edge dock uses too.
  const view = read('src/electron/renderer/limits/windowsView.js');
  assert.match(view, /function limitMeterNode\(color, percent, tone = 1\)/);
  assert.match(view, /const meter = limitMeterNode\(color, fillPercent, tone\)/);
  assert.match(css, /\.home-limit-window\.is-low \.home-limit-track\s*\{[^}]*var\(--yellow\)/s);
  assert.match(css, /\.home-limit-value-low\s*\{[^}]*var\(--yellow\)/s);
  assert.match(css, /\.home-limit-value-critical\s*\{[^}]*color:\s*var\(--red\)/s);
  assert.match(css, /\.home-limit-window\.is-exhausted:not\(\.home-module-limits-classic \*\) \.home-limit-reset\s*\{[^}]*color:\s*var\(--red\)/s);
  assert.doesNotMatch(css, /\.home-limit-value-critical\s*\{[^}]*display:\s*inline-flex/s);
  assert.doesNotMatch(css, /\.home-limit-value-critical::before/, 'colour alone marks a critical reading; no dot before it');
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.limit-meter-fill,[\s\S]*?\.tab-indicator\s*\{[^}]*transition:\s*none;/);
});

test('Home low-limit indicator setting is translated in every locale', () => {
  const { MESSAGES } = require('../../src/electron/renderer/i18n');
  for (const [locale, messages] of Object.entries(MESSAGES)) {
    assert.ok(messages['settings.home.showLimitBars'], `${locale} should translate the Home limit bar setting`);
  }
});

test('Home multi-account provider names are opt-in and persist through the settings boundary', () => {
  const app = read('src/electron/renderer/app.js');
  const css = read('src/electron/renderer/styles.css');

  assert.equal(desktopSettings().showHomeLimitProviderNames, false);
  assert.equal(readViewPreferences({ showHomeLimitProviderNames: '1' }, desktopSettings()).preferences.showHomeLimitProviderNames, true);
  assert.equal(normalizeViewPatch({ showHomeLimitProviderNames: 'true' }, desktopSettings()).showHomeLimitProviderNames, true);
  // A provider's row count is its account count — except MiMo, whose two
  // products of one account are two rows. Names resolve over the logical-account
  // grouping the Limits page groups by, so one account's lanes never earn an
  // account name and are told apart by their product word alone.
  assert.match(app, /const accountCount = id === 'mimo'\s*\? mimoAccountGroups\(providerEntries\)\.length\s*: providerEntries\.length;/);
  assert.match(app, /limitAccountTitle\(id, provider, index, providerEntries\)/);
  assert.match(app, /state\.settings\?\.showHomeLimitProviderNames === true \|\| state\.settings\?\.showToolIcons === false/);
  assert.match(app, /`\$\{providerTitle\} · \$\{accountTitle\}`/);
  assert.match(app, /const providerNamesRequired = state\.settings\?\.showToolIcons === false/);
  assert.match(app, /providerNamesInput\.checked = providerNamesRequired \|\| state\.settings\?\.showHomeLimitProviderNames === true/);
  assert.match(app, /providerNamesInput\.disabled = providerNamesRequired/);
  assert.match(app, /settings\.home\.providerNamesRequiredWithoutIcons/);
  assert.match(app, /requiredReasonText\.className = 'home-limit-provider-names-reason'/);
  assert.match(app, /providerNamesInput\.setAttribute\('aria-describedby', requiredReasonText\.id\)/);
  assert.match(css, /\.home-limit-provider-names-copy\s*\{[^}]*display:\s*grid/s);
  assert.match(css, /\.home-limit-provider-names-reason\s*\{[^}]*font-size:\s*0\.625rem/s);
  assert.match(app, /saveSettings\(\{ showHomeLimitProviderNames: providerNamesInput\.checked \}\)/);
  assert.match(app, /renderHomeIfVisible\(\)/);
  assert.match(app, /els\.toolIconsInput\.addEventListener\('change', async \(\) => \{\s*state\.settings\.showToolIcons = els\.toolIconsInput\.checked;\s*renderHomeIfVisible\(\);\s*await saveAppearanceFromControls\(\);\s*\}\);/);
});

test('Home provider name setting is translated in every locale', () => {
  const { MESSAGES } = require('../../src/electron/renderer/i18n');
  const expected = {
    en: 'Show provider names for multiple accounts',
    'zh-TW': '多帳號顯示提供者名稱',
    'zh-CN': '多账号显示提供商名称',
    ko: '여러 계정에 제공업체 이름 표시',
    ja: '複数アカウントでプロバイダー名を表示'
  };
  for (const [locale, label] of Object.entries(expected)) {
    assert.equal(MESSAGES[locale]['settings.home.showLimitProviderNames'], label);
    assert.ok(MESSAGES[locale]['settings.home.providerNamesRequiredWithoutIcons']);
  }
});

test('Home account display count defaults to three and is configurable', () => {
  const app = read('src/electron/renderer/app.js');
  const html = read('src/electron/renderer/index.html');

  assert.equal(desktopSettings().homeLimitAccountCount, 3);
  assert.equal(readViewPreferences({ homeLimitAccountCount: 29 }, desktopSettings()).preferences.homeLimitAccountCount, 12);
  assert.equal(normalizeViewPatch({ homeLimitAccountCount: 0 }, desktopSettings()).homeLimitAccountCount, 1);
  assert.match(app, /limit: state\.settings\?\.homeLimitAccountCount \?\? 3/);
  const renderSettings = app.slice(app.indexOf('function renderHomeLimitSettings'), app.indexOf('function renderHomeLimitProviderList'));
  assert.match(renderSettings, /countInput\.type = 'number'/);
  assert.match(renderSettings, /countInput\.min = '1'/);
  assert.match(renderSettings, /countInput\.max = '12'/);
  assert.match(renderSettings, /saveSettings\(\{ homeLimitAccountCount: Number\(countInput\.value\) \}\)/);
  assert.doesNotMatch(html, /homeLimitAccountCountInput|settings\.limits\.homeAccountCount/);
});

test('Home account display count setting is translated in every locale', () => {
  const { MESSAGES } = require('../../src/electron/renderer/i18n');
  for (const [locale, messages] of Object.entries(MESSAGES)) {
    assert.ok(messages['settings.home.limitAccountCount'], `${locale} should translate the Home account count setting`);
  }
});


test('Home displays separate WorkBuddy accounts unless quota totals are explicitly enabled', () => {
  const providers = ['a', 'b', 'c'].map((accountKey) => ({
    provider: 'workbuddy', accountKey, accountName: accountKey, status: 'ok', region: 'cn',
    windows: [{ kind: 'billing', label: 'Credits', metric: 'credits', currency: 'CREDITS', used: 20, remaining: 80, limit: 100 }]
  }));
  assert.equal(resolveHomeRows(providers).length, 3);
  assert.equal(resolveHomeRows(providers, { workbuddyQuotaTotalEnabled: false }).length, 3);
  const combined = resolveHomeRows(providers, { workbuddyQuotaTotalEnabled: true });
  assert.equal(combined.length, 1);
  assert.equal(combined[0].windows[0].remaining, 240);
  const partial = [providers[0], providers[1], { ...providers[2], status: 'unavailable', windows: [] }];
  assert.equal(resolveHomeRows(partial, { workbuddyQuotaTotalEnabled: true }).length, 2);
});


test('Home uses Cursor monthly period labels while preserving other billing labels', () => {
  for (const [providerId, kind, storedLabel, expected] of [
    ['cursor', 'billing', 'Included usage', 'Monthly'],
    ['cursor', 'weekly', 'Included usage', 'Weekly'],
    ['cursor', 'billing', 'Team pool', 'Team pool'],
    ['cursor', 'billing', 'Prepaid balance', 'Prepaid balance'],
    ['cursor', 'billing', '', 'Billing'],
    ['copilot', 'billing', 'Premium requests', 'Premium requests']
  ]) {
    const window = Object.freeze({ kind, label: storedLabel, remainingPercent: 80 });
    const row = renderHomeWindows([window], {}, '', providerId)[0];
    assert.equal(homeRowParts(row).label.textContent, expected);
    assert.equal(window.label, storedLabel);
  }
});


test('Home keeps Cursor period labels localized in Spanish and Portuguese', () => {
  for (const [locale, monthly, weekly] of [['es', 'Mensual', 'Semanal'], ['pt-BR', 'Mensal', 'Semanal']]) {
    for (const [kind, expected] of [['billing', monthly], ['weekly', weekly]]) {
      const window = Object.freeze({ kind, label: 'Included usage', remainingPercent: 80 });
      const row = renderHomeWindows([window], {}, '', 'cursor', locale)[0];
      assert.equal(homeRowParts(row).label.textContent, expected, `${locale}: ${kind}`);
      assert.equal(window.label, 'Included usage');
    }
  }
});

test('Home rows carry the identity and readings their change motion needs', () => {
  const [percent, state, money] = renderHomeWindows([
    { kind: 'weekly', remainingPercent: 42, resetsAt: '2026-10-07T00:00:00Z' },
    { kind: 'session', detail: 'unlimited' },
    { kind: 'billing', metric: 'credits', remaining: 4, remainingPercent: 40 }
  ], { homeLimitDisplayMode: 'rows', showLimitUsed: true }, '', 'claude');
  assert.equal(percent.attributes['data-limit-motion-key'], 'undefined\0claude\0Weekly');
  assert.equal(percent.attributes['data-limit-remaining-percent'], '42');
  assert.equal(percent.attributes['data-limit-reset-at'], '2026-10-07T00:00:00Z');
  const { value } = homeRowParts(percent);
  assert.equal(value.attributes['data-limit-motion-value'], '58', 'the reading follows used mode');
  assert.equal(value.attributes['data-limit-motion-text'], '58%');
  assert.equal(homeRowParts(state).value.attributes['data-limit-motion-value'], undefined, 'a non-percentage reading stays put');
  assert.equal(homeRowParts(money).value.attributes['data-limit-motion-value'], undefined, 'amounts stay put');
  const classic = renderHomeWindows([{ kind: 'weekly', remainingPercent: 42 }], { homeLimitDisplayMode: 'bars' })[0];
  assert.equal(classic.attributes['data-limit-motion-key'], undefined, 'the classic layouts stay static');
});

test('Home titles a sole third-party account by its own name and leaves groups unchanged', () => {
  const { applyAccountOrder } = require('../../src/electron/renderer/limits/accountSlotsPanel');
  const row = (accountName, adapterId = 'custom') => ({
    provider: 'thirdparty', adapterId, accountKey: `key-${accountName}`, accountName, accountLabel: accountName,
    planLabel: adapterId === 'custom' ? 'Custom' : 'Account', status: 'ok',
    windows: [{ kind: 'billing', metric: 'credits', label: 'Balance', remaining: 45.99, currency: 'CNY', showMeter: false }]
  });
  const titles = (rows, settings = {}, labels = {}) => resolveHomeRows(
    applyAccountOrder(rows, {}, '', { thirdparty: { labels } }, settings.maskLimitAccountEmails === true), settings
  ).map(({ name, plan }) => [name, plan]);

  assert.deepEqual(titles([row('Kimi')]), [['Kimi', 'Custom']]);
  assert.deepEqual(titles([row('Kimi')], {}, { 'key-Kimi': 'Moonshot' }), [['Moonshot', 'Custom']]);
  assert.deepEqual(titles([row('Kimi')], {}, { 'key-Kimi': '' }), [['Kimi', 'Custom']], 'a cleared rename returns to the profile name');
  assert.deepEqual(titles([row('work', 'newapi-account')]), [['thirdparty', 'New API · Account']]);
  assert.deepEqual(titles([row('work', 'newapi-account')], {}, { 'key-work': 'Relay' }), [['Relay', 'New API · Account']]);
  assert.deepEqual(titles([row('environment', 'newapi-account')]), [['thirdparty', 'New API · Account']]);

  const email = { 'key-Kimi': 'someone@example.com' };
  assert.equal(titles([row('Kimi')], {}, email)[0][0], 'someone@example.com');
  assert.equal(titles([row('Kimi')], { maskLimitAccountEmails: true }, email)[0][0], 's***e@example.com');

  // The provider name joins a sole account the way it joins several.
  for (const settings of [{ showHomeLimitProviderNames: true }, { showToolIcons: false }]) {
    assert.deepEqual(titles([row('Kimi')], settings), [['thirdparty · Kimi', 'Custom']]);
    assert.deepEqual(titles([row('work', 'newapi-account')], settings), [['thirdparty', 'New API · Account']]);
  }
  assert.deepEqual(titles([row('Kimi'), row('DeepSeek')]), [['Kimi', 'Custom'], ['DeepSeek', 'Custom']]);
  assert.deepEqual(titles([row('Kimi'), row('work', 'newapi-account')]), [['Kimi', 'Custom'], ['work', 'New API · Account']]);
});
