'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { normalizeLimitProvider } = require('../../src/shared/limits/core');
const vm = require('node:vm');

const {
  homeActivityHeatmapLayout,
  activityStatsForPeriod,
  homeDeviceRows,
  homeLimitAccounts,
  homeLimitAccountsForProviders,
  homeLimitsAwaitingFirstData,
  homeModelRows,
  longRangePeakDayTokens,
  homeToolRows,
  homeActivityWheelRoute,
  homeActivityScrollTarget,
  homeActivityScrollRecord,
  homeActiveDaysPresentation,
  homeTrendSummary,
  pickHomeHistory,
  patchDailyToday,
  historyPreviewKey,
  homeHistorySignature,
  shouldFetchHomeHistory,
  shouldRetryHomeHistory,
  homeHistoryFetchOutcome,
  limitWindowPaceRemainingPercent
} = require('../../src/electron/renderer/homeOverview');
const { limitProviderCompactWindows, limitProviderHomeWindows } = require('../../src/electron/renderer/limits/providerPresentation');
const limitProviderOrderApi = require('../../src/electron/renderer/limits/providerOrder');

const historyWithDays = { daily: [{ date: '2026-06-01', tokens: 10, cost: 1 }], monthly: [], summary: {} };
const emptyHistory = { daily: [], monthly: [], summary: {} };

test('Home carries Ollama wallet and spending amounts without inferred quota percentages', () => {
  const { parseOllamaUsageHtml } = require('../../src/shared/providers/ollama/limits');
  const { wallet } = require('../fixtures/ollamaCookieUsage.cjs');
  for (const html of [wallet, wallet.replace('<span>$18.25</span>', '')]) {
    const parsed = parseOllamaUsageHtml(html);
    const [row] = homeLimitAccounts([{ providerId: 'ollama', windows: parsed.windows }]);
    assert.ok(row);
    for (const window of row.windows) {
      assert.equal(window.remainingPercent, null);
      assert.equal(window.showMeter, false);
    }
    if (html === wallet) {
      assert.equal(row.windows.length, 1);
      assert.equal(row.windows[0].remaining, 18.25);
      assert.deepEqual(row.windows[0].detailEntries, [['Monthly credits used', '$4.50'], { full: 'Refills to $30 in 3 weeks.' }]);
      assert.equal(row.windows[0].resetDescription, '');
    } else {
      assert.equal(row.windows.find((w) => w.metric === 'spend').value, '$4.50');
    }
  }
});

test('Home lists Hermes allowances in Portal order with the top-up balance last', () => {
  const { parseHermesAccount } = require('../../src/shared/providers/hermes/limits');
  const now = Date.parse('2026-06-01T00:00:00Z');
  const gauge = (id, scope, hours) => ({ id, scope, label: id, used_bp: 5000, resets_at_ms: now + hours * 3_600_000 });
  const parsed = parseHermesAccount({
    subscription: { plan: 'Ultra' },
    paid_service_access: { purchased_credits_remaining: 12.5 },
    usage_window: { gauges: [gauge('day', 'all', 4), gauge('week', 'all', 72), gauge('month', 'all', 300), gauge('top_tier', 'top_tier', 300)] }
  }, now);
  const [row] = homeLimitAccounts([{ providerId: 'hermes', windows: parsed.windows }]);
  assert.deepEqual(row.windows.map((w) => w.label), ['Daily', 'Weekly', 'Monthly', 'Large models', 'Top-up credits']);
});

test('Home keeps Ollama included quota before balance and folds monthly spend into the balance tooltip', () => {
  const { parseOllamaBalance } = require('../../src/shared/providers/ollama/limits');
  const parsed = parseOllamaBalance({ included: { balance_usd: 52.5, allowance_usd: 60 }, purchased: { balance_usd: 18.25 } });
  const [row] = homeLimitAccounts([{ providerId: 'ollama', windows: parsed.windows }]);
  assert.deepEqual(row.windows.map((w) => w.label), ['Included credits', 'Credit balance']);
  assert.deepEqual(row.windows[1].detailEntries, [['Monthly credits used', '$7.50']]);
  assert.equal(row.windows[1].remainingPercent, null);
  assert.equal(homeLimitAccounts([{ providerId: 'thirdparty', windows: parsed.windows }])[0].windows.length, 3, 'only Ollama folds its spend into the wallet');
  const [hiddenSpend] = homeLimitAccounts([{ providerId: 'ollama', windows: parsed.windows }], 3, { isWindowHidden: (_, w) => w.metric === 'spend' });
  assert.equal(hiddenSpend.windows.length, 2);
  assert.deepEqual(hiddenSpend.windows[1].detailEntries, []);
});

test('Home activity heatmap is a scaled copy of the dashboard heatmap', () => {
  assert.deepEqual(homeActivityHeatmapLayout(), { cell: 9, gap: 3, radius: 2 });

  const rendererDir = path.join(__dirname, '../../src/electron/renderer');
  const css = fs.readFileSync(path.join(rendererDir, 'styles.css'), 'utf8');
  const dashboardCss = fs.readFileSync(path.join(rendererDir, 'dashboard', 'dashboard.css'), 'utf8');
  const rule = (source, selector) => {
    const start = source.indexOf(`${selector} {`);
    assert.notEqual(start, -1, `missing CSS rule: ${selector}`);
    return source.slice(start, source.indexOf('}', start) + 1);
  };
  const fill = (source, selector) => /fill:\s*([^;]+);/.exec(rule(source, selector))?.[1];
  const levels = [
    ['.home-activity-canvas .heat', '.heat.lvl-0'],
    ['.home-activity-canvas .heat.lvl-1', '.heat.lvl-1'],
    ['.home-activity-canvas .heat.lvl-2', '.heat.lvl-2'],
    ['.home-activity-canvas .heat.lvl-3', '.heat.lvl-3'],
    ['.home-activity-canvas .heat.lvl-4', '.heat.lvl-4']
  ];

  for (const [homeSelector, dashboardSelector] of levels) {
    assert.equal(fill(css, homeSelector), fill(dashboardCss, dashboardSelector));
  }
  assert.doesNotMatch(rule(css, '.home-activity-scroll'), /padding-block/);
  assert.match(rule(css, '.home-activity-canvas .heat-bright-layer'), /pointer-events:\s*none/);
  const homeActivityHoverRule = css.match(
    /\.home-activity-canvas \.heat\[data-active="true"\],\s*\.home-activity-canvas \.heat:hover\s*\{([^}]*)\}/
  );
  assert.ok(homeActivityHoverRule, 'Home activity hover rule exists');
  assert.doesNotMatch(homeActivityHoverRule[1], /transform\s*:\s*scale/);
  assert.match(rule(css, '.home-activity-tooltip'), /position:\s*fixed/);
  assert.match(rule(css, '.home-activity-tooltip'), /background:\s*rgba\(var\(--panel-rgb\), 0\.58\)/);
  assert.match(rule(css, '.home-activity-tooltip'), /backdrop-filter:\s*blur\(10px\) saturate\(120%\)/);
  assert.match(rule(css, '.home-activity-canvas .heat-month'), /fill:\s*rgba\(var\(--line-rgb\), 0\.5\)/);
});

test('Home uses exact all-time active days only when aggregation is complete', () => {
  const cells = [{ tokens: 10 }, { tokens: 0 }, { tokens: 20 }];
  assert.deepEqual(homeActiveDaysPresentation({
    requestedWindow: 'all',
    summary: { activeDays: 450, activeDaysComplete: true },
    cells
  }), { window: 'all', count: 450 });
  assert.deepEqual(homeActiveDaysPresentation({
    requestedWindow: 'all',
    summary: { activeDays: 450, activeDaysComplete: false },
    cells
  }), { window: 'year', count: 2 });
  assert.deepEqual(homeActiveDaysPresentation({
    requestedWindow: 'all',
    summary: { activeDays: 450 },
    cells
  }), { window: 'year', count: 2 });
});

test('Home keeps an explicit 12-month active-days selection', () => {
  assert.deepEqual(homeActiveDaysPresentation({
    requestedWindow: 'year',
    summary: { activeDays: 450, activeDaysComplete: true },
    cells: [{ tokens: 10 }, { tokens: 0 }]
  }), { window: 'year', count: 1 });
});

test('Home module selection is independent from main view preferences', () => {
  const rendererSource = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/app.js'), 'utf8');
  const match = rendererSource.match(/function homeModuleIds\(\) \{([\s\S]*?)\n\}/);
  assert.ok(match, 'homeModuleIds exists');
  assert.doesNotMatch(match[1], /hiddenViewSet|effectiveViewDisplayOrderValue|VIEW_DISPLAY_OPTIONS/);
  assert.match(match[1], /hiddenHomeModuleSet|orderedHomeModules|HOME_MODULE_OPTIONS/);
  assert.match(rendererSource, /function renderHomeToolModule/);
  assert.match(rendererSource, /function renderHomeDeviceModule/);
});

test('Home activity uses a custom spotlight hover instead of native SVG titles', () => {
  const rendererSource = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/app.js'), 'utf8');
  const match = rendererSource.match(/function renderHomeTrendsModule\(\) \{([\s\S]*?)\n\}\n\nfunction renderHome/);
  assert.ok(match, 'renderHomeTrendsModule exists');
  assert.match(match[1], /spotlightId:\s*'homeActivitySpotlight'/);
  assert.doesNotMatch(match[1], /titleOf:/);
  assert.match(match[1], /tokenIntensity/);
  assert.match(rendererSource, /computeHeatmapIntensities\(daily\)/);
});

test('leaving Home dismisses the body-owned heatmap tooltip', () => {
  const rendererSource = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/app.js'), 'utf8');
  const renderAppContent = rendererSource.match(/function renderAppContent\([^)]*\) \{([\s\S]*?)\n\}\n\nfunction setStatus/);
  assert.ok(renderAppContent);
  assert.match(renderAppContent[1], /breakdown !== 'home'[\s\S]*?hideHomeActivityTooltip\(\)/);
});

test('Home device rows keep only the local badge and mute stale devices without status text', () => {
  const rendererSource = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/app.js'), 'utf8');
  const match = rendererSource.match(/function renderHomeDeviceModule\(\) \{([\s\S]*?)\n\}\n\nfunction dailyWithHeatIntensity/);
  assert.ok(match, 'renderHomeDeviceModule exists');
  assert.match(match[1], /home-device-badge/);
  assert.match(match[1], /badge\.textContent = 'you'/);
  assert.match(match[1], /if \(row\.isLocal\)/);
  assert.match(match[1], /item\.classList\.add\('is-stale'\)/);
  assert.match(match[1], /label\.append\(badge\)/);
  assert.match(match[1], /if \(allRows\.length > 1\) \{[\s\S]*?item\.append\(share\)/, 'a share column appears only beside another device');
  assert.doesNotMatch(match[1], /textContent = t\('home\.staleDevice'\)/, 'a stale tile is muted, never labelled');
  assert.doesNotMatch(match[1], /t\('home\.localDevice'\)/);
  assert.doesNotMatch(match[1], /badge\.textContent = row\.isLocal \? t\('home\.localDevice'\) : t\('home\.staleDevice'\)/);
});

test('homeLimitAccounts keeps account windows together and sorts lowest remaining first', () => {
  const rows = homeLimitAccounts([
    {
      key: 'codex:1',
      providerId: 'codex',
      name: 'secondary@example.com',
      color: '#49a3b0',
      windows: [
        { kind: 'session', usedPercent: 30 },
        { kind: 'weekly', usedPercent: 5 }
      ]
    },
    {
      key: 'codex:0',
      providerId: 'codex',
      name: 'primary@example.com',
      color: '#49a3b0',
      windows: [
        { kind: 'weekly', usedPercent: 57, resetDescription: '4d 13h' },
        { kind: 'session', usedPercent: 100, resetDescription: '32m' }
      ]
    }
  ]);

  assert.equal(rows.length, 2);
  assert.equal(rows[0].name, 'primary@example.com');
  assert.equal(rows[0].providerId, 'codex');
  assert.equal(rows[0].lowestRemaining, 0);
  assert.deepEqual(rows[0].windows.map((window) => window.kind), ['session', 'weekly']);
  assert.deepEqual(rows[0].windows.map((window) => window.remainingPercent), [0, 43]);
  assert.equal(rows[1].lowestRemaining, 70);
});

test('Home lists named additional Codex windows after the canonical quotas', () => {
  const windows = [
    { kind: 'session', label: 'GPT-5.3-Codex-Spark', additional: true, windowMinutes: 300, remainingPercent: 100 },
    { kind: 'session', label: '5-hour', remainingPercent: 40 },
    { kind: 'weekly', label: 'GPT-5.3-Codex-Spark', additional: true, windowMinutes: 10080, remainingPercent: 90 },
    { kind: 'weekly', label: 'Weekly', remainingPercent: 70 }
  ];
  assert.deepEqual(limitProviderCompactWindows('codex', windows).map((window) => window.additional === true), [false, false],
    'the compact pick other surfaces lead with keeps only the canonical windows');
  const [row] = homeLimitAccounts([{
    key: 'codex:0',
    providerId: 'codex',
    name: 'Codex',
    windows: limitProviderHomeWindows('codex', windows)
  }]);

  assert.deepEqual(row.windows.map((window) => [window.kind, window.label, window.additional === true]), [
    ['session', '5-hour', false],
    ['weekly', 'Weekly', false],
    ['session', 'GPT-5.3-Codex-Spark', true],
    ['weekly', 'GPT-5.3-Codex-Spark', true]
  ]);
  assert.deepEqual(row.windows.map((window) => window.windowMinutes ?? null), [null, null, 300, 10080]);
});

test('Home lists every window of an account in shortest-cycle-first order', () => {
  const [row] = homeLimitAccounts([{
    key: 'volcengine:0',
    providerId: 'volcengine',
    name: 'Agent Plan Medium',
    windows: [
      { kind: 'billing', remainingPercent: 40 },
      { kind: 'weekly', remainingPercent: 50 },
      { kind: 'daily', remainingPercent: 60 },
      { kind: 'session', remainingPercent: 70 }
    ]
  }]);

  assert.deepEqual(row.windows.map((window) => window.kind), ['session', 'daily', 'weekly', 'billing']);
});

test('Home pace is the time left in a rolling window over its length', () => {
  const nowMs = Date.parse('2026-10-06T08:00:00Z');
  const weekly = { kind: 'weekly', remainingPercent: 30, windowMinutes: 10080, resetsAt: '2026-10-09T20:00:00Z' };
  assert.equal(limitWindowPaceRemainingPercent(weekly, nowMs), 50);
  assert.equal(limitWindowPaceRemainingPercent({ ...weekly, boundaryKind: 'reset' }, nowMs), 50);
  assert.equal(limitWindowPaceRemainingPercent({ ...weekly, resetsAt: '2026-10-06T08:00:00Z' }, nowMs), 0);
  for (const window of [
    null,
    { ...weekly, windowMinutes: null },
    { ...weekly, windowMinutes: 0 },
    { ...weekly, resetsAt: null },
    { ...weekly, resetsAt: 'not a date' },
    { ...weekly, resetsAt: '2026-10-06T07:59:00Z' },
    { ...weekly, resetsAt: '2026-10-20T08:00:00Z' },
    { ...weekly, boundaryKind: 'expiry' },
    { ...weekly, boundaryKind: 'mixed' },
    { ...weekly, showMeter: false },
    { ...weekly, metric: 'credits' }
  ]) {
    assert.equal(limitWindowPaceRemainingPercent(window, nowMs), null);
  }
});

test('homeLimitAccounts keeps a real billing remaining percentage fallback', () => {
  const rows = homeLimitAccounts([
    {
      key: 'opencode:0',
      name: 'OpenCode',
      windows: [
        { kind: 'billing', remainingPercent: 93, resetDescription: '15d 16h' },
        { kind: 'balance', showMeter: false, remaining: 20 }
      ]
    }
  ]);

  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].windows.map((window) => ({ kind: window.kind, remainingPercent: window.remainingPercent })), [
    { kind: 'billing', remainingPercent: 93 }
  ]);
});

test('homeLimitAccounts keeps Zed Edit Predictions and Token Spend as two quota windows', () => {
  const [row] = homeLimitAccounts([{
    key: 'zed:0',
    providerId: 'zed',
    name: 'Zed',
    windows: [
      {
        kind: 'billing',
        limitId: 'zed.token-spend',
        label: 'Token Spend',
        used: 2.5,
        limit: 10,
        usedPercent: 25,
        showMeter: true
      },
      {
        kind: 'billing',
        limitId: 'zed.edit-predictions',
        label: 'Edit Predictions',
        usedPercent: 0,
        detail: 'Unlimited',
        value: 'Unlimited',
        showMeter: true
      }
    ]
  }]);

  assert.equal(row.providerId, 'zed');
  assert.deepEqual(row.windows.map((window) => ({
    label: window.label,
    remainingPercent: window.remainingPercent,
    showMeter: window.showMeter,
    detail: window.detail,
    value: window.value,
    resetsAt: window.resetsAt
  })), [
    {
      label: 'Token Spend',
      remainingPercent: 75,
      showMeter: true,
      detail: '',
      value: '',
      resetsAt: undefined
    },
    {
      label: 'Edit Predictions',
      remainingPercent: 100,
      showMeter: true,
      detail: 'Unlimited',
      value: 'Unlimited',
      resetsAt: undefined
    }
  ]);
});

test('homeLimitAccountsForProviders includes Grok billing and DeepSeek balance rows', () => {
  const rows = homeLimitAccountsForProviders({
    providers: [
      {
        provider: 'grok',
        windows: [
          { kind: 'billing', label: 'Monthly', remainingPercent: 100, resetDescription: '2d 15h' }
        ]
      },
      {
        provider: 'deepseek',
        balance: { amount: 4.61, monthSpend: 0, currency: 'CNY' },
        windows: [{ kind: 'billing', metric: 'credits', label: 'Balance', remaining: 4.61, currency: 'CNY' }]
      }
    ],
    providerOptions: [
      { id: 'grok', label: 'Grok' },
      { id: 'deepseek', label: 'DeepSeek' }
    ],
    enabledProviderIds: ['grok', 'deepseek'],
    colors: { grok: '#9aa0aa', deepseek: '#4d72ff' },
    limit: 5
  });

  assert.deepEqual(rows.map((row) => row.providerId), ['grok', 'deepseek']);
  assert.deepEqual(rows[0].windows.map((window) => [window.kind, window.label, window.remainingPercent]), [
    ['billing', 'Monthly', 100]
  ]);
  assert.deepEqual(rows[1].windows.map((window) => [window.kind, window.metric, window.label, window.remainingPercent, window.remaining, window.currency, window.value]), [
    ['billing', 'credits', 'Balance', 100, 4.61, 'CNY', '']
  ]);
});

test('homeLimitsAwaitingFirstData is false once every enabled provider has reported', () => {
  const awaiting = homeLimitsAwaitingFirstData({
    providers: [{ provider: 'claude' }, { provider: 'zai' }],
    providerOptions: [{ id: 'claude' }, { id: 'zai' }],
    enabledProviderIds: ['claude', 'zai']
  });
  assert.equal(awaiting, false);
});

test('homeLimitsAwaitingFirstData is true when an enabled provider has no entry yet (cold start)', () => {
  const awaiting = homeLimitsAwaitingFirstData({
    providers: [{ provider: 'claude' }],
    providerOptions: [{ id: 'claude' }, { id: 'zai' }],
    enabledProviderIds: ['claude', 'zai']
  });
  assert.equal(awaiting, true);
});

test('homeLimitsAwaitingFirstData is false when every candidate provider is hidden', () => {
  assert.equal(homeLimitsAwaitingFirstData({
    providers: [],
    providerOptions: [{ id: 'claude' }],
    enabledProviderIds: ['claude'],
    hiddenProviderIds: ['claude']
  }), false);
});

test('homeLimitsAwaitingFirstData is false when no provider is enabled', () => {
  assert.equal(homeLimitsAwaitingFirstData({
    providers: [],
    providerOptions: [{ id: 'claude' }],
    enabledProviderIds: []
  }), false);
});

const HOME_GHOST_FUNCTIONS = ['ghostCell', 'ghostBar', 'homeGhostRow', 'homeGhostModule'];

function appFunctions(names) {
  const source = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/app.js'), 'utf8');
  return names.map((functionName) => {
    const start = source.indexOf(`function ${functionName}(`);
    assert.notEqual(start, -1, `${functionName} exists`);
    const end = source.indexOf('\n}\n', start);
    assert.notEqual(end, -1, `${functionName} closes`);
    return source.slice(start, end + 2);
  }).join('\n');
}

function fakeElement() {
  const classes = new Set();
  return {
    className: '',
    children: [],
    attributes: {},
    classList: { add: (name) => classes.add(name), contains: (name) => classes.has(name) },
    addEventListener() {},
    append(...children) { this.children.push(...children); },
    setAttribute(name, value) { this.attributes[name] = value; }
  };
}

// The shell records what the module's head says; the body holds the ghosts.
function fakeHomeShell() {
  const shell = { module: fakeElement(), body: fakeElement(), meta: undefined };
  return { shell, homeModuleShell: (kind, title, viewId, meta) => { shell.meta = meta; return shell; } };
}

for (const { name, settings, mode = 'local', expected, pending } of [
  { name: 'limits are globally disabled', settings: { limitsEnabled: false, limitProviders: 'claude' }, expected: 'home.noLimits', pending: false },
  { name: 'all providers are deselected', settings: { limitsEnabled: true, limitProviders: '' }, expected: 'home.noLimits', pending: false },
  { name: 'an enabled provider is awaiting its first data', settings: { limitsEnabled: true, limitProviders: 'claude' }, expected: 'home.limitsInitializing', pending: true },
  { name: 'a synced view has no reading for an enabled provider', settings: { limitsEnabled: true, limitProviders: 'claude' }, mode: 'sync', expected: 'home.limitsInitializing', pending: false }
]) {
  test(`Home limits empty state when ${name}`, () => {
    const functions = appFunctions(['desktopLimitProviders', 'desktopLimitRecords', 'configuredLimitProviderSelection', 'enabledLimitProviderSet', 'homeLimitRows', 'renderHomeLimitModule', ...HOME_GHOST_FUNCTIONS]);
    const { shell, homeModuleShell } = fakeHomeShell();
    vm.runInNewContext(`const HOME_GHOST_ROWS = 3;\n${functions}\nrenderHomeLimitModule();`, {
      state: { settings, mode, stats: { limits: { providers: [] } } },
      accountSlotLists: {},
      window: { TokenMonitorAccountSlotsPanel: require('../../src/electron/renderer/limits/accountSlotsPanel') },
      homeModulePreferencesApi: require('../../src/electron/renderer/homeModulePreferences'),
      LIMIT_PROVIDERS: [{ id: 'claude', label: 'Claude' }],
      DEFAULT_LIMIT_PROVIDER_ORDER: 'claude',
      limitProviderOrderApi,
      homeOverviewApi: { homeLimitAccountsForProviders, homeLimitsAwaitingFirstData },
      limitWindowsView: require('../../src/electron/renderer/limits/windowsView').createLimitWindowsView({
        presentation: require('../../src/electron/renderer/limits/providerPresentation'),
        settings: () => settings
      }),
      clientColors: {},
      modelColors: {},
      hiddenHomeLimitProviderSet: () => new Set(),
      homeModuleShell,
      document: { createElement: fakeElement },
      t: (key) => key
    });
    assert.equal(shell.meta, expected);
    assert.equal(shell.module.classList.contains('is-pending'), pending);
    const [list] = shell.body.children;
    assert.equal(list.attributes['aria-hidden'], 'true');
    assert.deepEqual(list.children.map((row) => row.className), ['home-limit-account is-ghost', 'home-limit-account is-ghost']);
  });
}

for (const { kind, render, title, empty } of [
  { kind: 'tool', render: 'renderHomeToolModule', title: 'home.tools', empty: 'home.noTools' },
  { kind: 'model', render: 'renderHomeModelModule', title: 'home.models', empty: 'home.noModels' }
]) {
  test(`Home ${kind} keeps static rows and explains an empty period after loading`, () => {
    const state = { settings: { homeModuleCounts: { [kind]: 5 } }, stats: { nativeRangesPending: true } };
    const renderModule = vm.runInNewContext(`${appConstants(['HOME_GHOST_ROWS'])}\n${appFunctions([...HOME_GHOST_FUNCTIONS, 'homeEmptyUsageModule', 'homeModuleShell', render])}\n${render};`, {
      state,
      homeModulePreferencesApi: require('../../src/electron/renderer/homeModulePreferences'),
      homeOverviewApi: { homeToolRows, homeModelRows },
      homeToolSourceRows: () => [],
      modelRowsForPeriod: () => [],
      VIEW_ICON_CLASSES: {},
      document: { createElement: fakeElement },
      t: (key) => key
    });

    const period = { totalTokens: 0 };
    const loading = renderModule(period);
    assert.equal(loading.attributes['aria-label'], `${title}: home.usageCollecting`);
    assert.equal(loading.classList.contains('is-pending'), true);
    const [list] = loading.children[1].children;
    assert.equal(list.children.length, 3, 'ghosts cap at three rows');
    assert.ok(list.children.every((row) => row.className === `home-list-row home-${kind}-row is-ghost`));

    state.stats = {};
    const settled = renderModule(period);
    assert.equal(settled.classList.contains('is-pending'), false);
    assert.equal(settled.attributes['aria-label'], `${title}: ${empty}`);
    const [heading, body] = settled.children;
    assert.equal(heading.children[1].children[0].textContent, empty);
    const [rows] = body.children;
    assert.equal(rows.attributes['aria-hidden'], 'true');
    assert.equal(rows.children.length, 3);
    assert.ok(rows.children.every((row) => row.className === `home-list-row home-${kind}-row is-ghost`));
  });
}

for (const { mode, compact } of [{ mode: 'compact', compact: true }, { mode: 'detailed', compact: false }]) {
  test(`Home session ghosts follow the ${mode} session layout`, () => {
    const { shell, homeModuleShell } = fakeHomeShell();
    vm.runInNewContext(`const HOME_GHOST_ROWS = 3;\n${appFunctions([...HOME_GHOST_FUNCTIONS, 'homeEmptyUsageModule'])}\nhomeEmptyUsageModule('session', 'home.sessions', 'home.noSessions');`, {
      state: { settings: { homeSessionDisplayMode: mode }, stats: {} },
      homeModulePreferencesApi: require('../../src/electron/renderer/homeModulePreferences'),
      homeModuleShell,
      document: { createElement: fakeElement },
      t: (key) => key
    });
    const [row] = shell.body.children[0].children;
    assert.equal(row.className.split(' ').includes('is-compact'), compact);
    assert.equal(row.children.some((child) => child.className === 'home-session-meta'), !compact);
  });
}

function appConstants(names) {
  const source = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/app.js'), 'utf8');
  return names.map((name) => {
    const start = source.indexOf(`const ${name} = `);
    assert.notEqual(start, -1, `${name} exists`);
    return source.slice(start, source.indexOf(';\n', start) + 2);
  }).join('\n');
}

for (const { breakdown, pending, expected } of [
  { breakdown: 'project', pending: true, expected: 'home.usageCollecting' },
  { breakdown: 'project', pending: false, expected: 'projects.empty' },
  { breakdown: 'model', pending: false, expected: 'home.noModels' }
]) {
  test(`an empty ${breakdown} list ghosts its rows and says ${expected}`, () => {
    const [reason, list] = vm.runInNewContext(`${appConstants(['BREAKDOWN_EMPTY_KEYS', 'BREAKDOWN_GHOST_ROWS'])}\n${appFunctions(['ghostCell', 'ghostBar', 'breakdownGhostRow', 'breakdownGhostNodes'])}\nbreakdownGhostNodes(${pending});`, {
      state: { breakdown },
      document: { createElement: fakeElement },
      t: (key) => key
    });
    assert.equal(reason.textContent, expected);
    assert.equal(reason.attributes.role, 'status');
    assert.equal(list.attributes['aria-hidden'], 'true');
    assert.equal(list.className.split(' ').includes('is-pending'), pending);
    assert.ok(list.children.length > 0 && list.children.every((row) => row.className === 'row is-ghost'));
  });
}

test('a loading range keeps its list or transcript placeholders across ticks', () => {
  let rebuilt = 0;
  const breakdown = { dataset: {}, children: [],
    replaceChildren(...children) { rebuilt++; this.children = children; },
    querySelector() { return this.children.find((child) => child.className.includes('ghost-list')) || null; } };
  const context = { state: { breakdown: 'session', rowSignature: 'old', searchRowsCache: {} }, els: { breakdown },
    document: { createElement: fakeElement }, t: (key) => key, renderSessionPager() {},
    setSessionSearchStatus: (query, count) => { context.searchStatus = [query, count]; } };
  const loading = vm.runInNewContext(`${appConstants(['BREAKDOWN_EMPTY_KEYS', 'BREAKDOWN_GHOST_ROWS', 'SESSION_DETAIL_GHOST_ROWS'])}
${appFunctions(['ghostCell', 'ghostBar', 'breakdownGhostRow', 'breakdownGhostNodes', 'sessionDetailGhostNodes', 'renderPeriodLoadingRows'])}
renderPeriodLoadingRows`, context);
  loading('Loading session details…');
  loading('Loading session details…');
  const [reason, list] = breakdown.children;
  assert.equal(reason.textContent, 'Loading session details…');
  assert.equal(list.className.split(' ').includes('is-pending'), true);
  assert.equal(rebuilt, 1);
  assert.equal(context.state.rowSignature, '');
  assert.equal(context.state.searchRowsCache, null);
  assert.deepEqual(context.searchStatus, ['', 0]);

  context.state.openSession = { kind: 'session', period: 'today' };
  loading('Loading session details…');
  loading('Loading session details…');
  assert.equal(rebuilt, 2, 'the transcript skeleton replaces the list once');
  assert.equal(breakdown.children[0].textContent, 'Loading session details…');
  assert.ok(breakdown.children[1].children.length > 0);
  assert.ok(breakdown.children[1].children.every(row => row.className === 'detail-exchange is-ghost'));
  context.state.openSession = { kind: 'session-group' };
  loading('Loading session details…');
  assert.equal(rebuilt, 3);
  assert.ok(breakdown.children[1].children.length > 0);
  assert.ok(breakdown.children[1].children.every(row => row.className === 'row is-ghost'));
});

test('before the first snapshot Home ghosts its usage modules and keeps Limits live', () => {
  const node = (id) => ({ id, dataset: {}, classList: { contains: () => false }, remove() {} });
  const homePanel = { children: [], insertBefore(child) { this.children.push(child); } };
  const ghosts = [];
  const calls = [];
  const context = {
    state: { stats: null, period: 'week', settings: {}, periodLoadingReason: 'home.usageCollecting' },
    els: { homePanel }, pluginContent: null, t: (key) => key,
    homeModuleIds: () => ['limits', 'tool', 'model', 'session', 'device', 'trends'],
    homeModulePreferencesApi: { homeModuleCount: () => 5 },
    homeGhostModule: (id, title, viewId, options) => { ghosts.push([id, title, options.reason, options.pending]); return node(id); },
    renderHomeLimitModule: () => { calls.push('limits'); return node('limits'); },
    loadHomeHistory: () => calls.push('history'),
    scheduleHomeSessionRepaint: () => calls.push('sessionRepaint'),
    homeLimitMotion: { capture() {}, animate() {} },
    rendererDom: { reconcile: (current, next) => next },
    updateHomeActivity() {}
  };
  vm.runInNewContext(`${appConstants(['HOME_GHOST_ROWS', 'HOME_PERIOD_MODULE_TITLES', 'HOME_USAGE_MODULE_TITLES'])}\n${appFunctions(['renderHome'])}\nrenderHome();`, context);
  assert.deepEqual(calls, ['limits']);
  assert.deepEqual(ghosts, [
    ['tool', 'home.tools', 'home.usageCollecting', true],
    ['model', 'home.models', 'home.usageCollecting', true],
    ['session', 'home.sessions', 'home.usageCollecting', true],
    ['device', 'home.devices', 'home.usageCollecting', true],
    ['trends', 'home.activity', 'home.usageCollecting', true]
  ]);
  assert.deepEqual(homePanel.children.map((child) => child.id), ['limits', 'tool', 'model', 'session', 'device', 'trends']);
});

test('a transcript still loading ghosts its exchanges under the loading line', () => {
  const [reason, list] = vm.runInNewContext(`${appConstants(['SESSION_DETAIL_GHOST_ROWS'])}\n${appFunctions(['ghostCell', 'ghostBar', 'sessionDetailGhostNodes'])}\nsessionDetailGhostNodes();`, {
    document: { createElement: fakeElement },
    t: (key) => key
  });
  assert.equal(reason.textContent, 'detailLoading');
  assert.equal(reason.attributes.role, 'status');
  assert.equal(list.attributes['aria-hidden'], 'true');
  assert.equal(list.className.split(' ').includes('is-pending'), true);
  assert.ok(list.children.length > 0 && list.children.every((row) => row.className === 'detail-exchange is-ghost'));
});

test('Trends shows a loading range as pending ghosts under the loading reason', () => {
  const [cap, ghost] = vm.runInNewContext(`${appFunctions(['ghostCell', 'ghostBar', 'trendsGhostNodes'])}\ntrendsGhostNodes();`, {
    state: { stats: {}, periodLoadingReason: 'Loading history…' },
    document: { createElement: fakeElement, createTextNode: (text) => ({ text }) },
    t: (key) => key
  });
  assert.equal(cap.children[0].textContent, 'Loading history…');
  assert.equal(ghost.className.split(' ').includes('is-pending'), true);
});

for (const { name, stats, trendsActivating, expected } of [
  { name: 'history is still being scanned', stats: { nativeRangesPending: true }, trendsActivating: false, expected: 'home.historyLoading' },
  { name: 'there is no history', stats: {}, trendsActivating: false, expected: 'trends.empty' }
]) {
  test(`empty Trends keeps its layout when ${name}`, () => {
    const [cap, ghost] = vm.runInNewContext(`${appFunctions(['ghostCell', 'ghostBar', 'trendsGhostNodes'])}\ntrendsGhostNodes();`, {
      state: { stats, trendsActivating },
      document: { createElement: fakeElement, createTextNode: (text) => ({ text }) },
      t: (key) => key
    });
    assert.equal(cap.children[0].textContent, expected);
    assert.equal(ghost.className.split(' ').includes('is-pending'), expected === 'home.historyLoading');
    assert.deepEqual(ghost.children.map((child) => child.className), ['trends-ghost-plot', 'trends-axis', 'trends-stats']);
  });
}

test('Home keeps both MiniMax readings named and in their own units', () => {
  const presentation = require('../../src/electron/renderer/limits/providerPresentation');
  const settings = { homeLimitAccountCount: 12 };
  const view = require('../../src/electron/renderer/limits/windowsView').createLimitWindowsView({
    presentation,
    accountIdentity: require('../../src/electron/renderer/accountIdentity'),
    settings: () => settings
  });
  const codeKey = `sha256:${'a'.repeat(64)}`;
  const apiKey = `sha256:${'b'.repeat(64)}`;
  const providers = [
    { provider: 'minimax', source: 'oauth', status: 'ok', region: 'cn', accountKey: codeKey, accountLabel: 'MiniMax Code',
      windows: [{ kind: 'billing', metric: 'credits', label: 'Credits', remaining: 4624, currency: 'CREDITS' }] },
    { provider: 'minimax', source: 'api', status: 'ok', region: 'cn', accountKey: apiKey, relatedAccountKey: codeKey, accountLabel: 'Pay-as-you-go',
      windows: [{ kind: 'billing', metric: 'credits', label: 'Balance', remaining: 14.97, currency: 'CNY' }] }
  ].map(normalizeLimitProvider);
  const source = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/app.js'), 'utf8');
  const start = source.indexOf('function homeLimitRows(');
  const fn = source.slice(start, source.indexOf('\n}\n', start) + 2);
  for (const showHomeLimitProviderNames of [false, true]) {
    settings.showHomeLimitProviderNames = showHomeLimitProviderNames;
    const rows = vm.runInNewContext(`${fn}\nhomeLimitRows();`, {
      accountSlotLists: {},
      state: { settings, stats: { limits: { providers } } },
      homeModulePreferencesApi: require('../../src/electron/renderer/homeModulePreferences'),
      desktopLimitProviders: () => [{ id: 'minimax', label: 'Minimax' }], desktopLimitRecords: () => providers,
      LIMIT_PROVIDERS: [{ id: 'minimax', label: 'Minimax' }],
      clientColors: {}, modelColors: {}, enabledLimitProviderSet: () => new Set(['minimax']), hiddenHomeLimitProviderSet: () => new Set(),
      limitProviderOrderApi, limitWindowsView: view, limitProviderPresentationApi: presentation,
      limitUsageItemsApi: require('../../src/shared/limits/usageItems'),
      limitAccountTitle: (...args) => view.limitAccountTitle(...args),
      homeOverviewApi: { homeLimitAccountsForProviders }
    });
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map(row => row.name), ['Minimax', 'Minimax']);
    assert.deepEqual(new Set(Array.from(rows, row => `${row.windows[0].remaining}:${row.windows[0].currency}`)),
      new Set(['4624:CREDITS', '14.97:CNY']));
  }
});

test('homeLimitAccountsForProviders includes MiMo Token Plan status and balance', () => {
  const rows = homeLimitAccountsForProviders({
    providers: [
      {
        provider: 'mimo',
        windows: [{ kind: 'billing', metric: 'credits', label: 'Balance', remaining: 7.51, currency: 'CNY' }],
        balance: { amount: 7.51, currency: 'CNY', planStatus: 'active', planUsed: 250, planLimit: 1000 }
      },
      {
        provider: 'mimo',
        windows: [
          { kind: 'billing', label: 'Token Plan', remainingPercent: 100 },
          { kind: 'billing', metric: 'credits', label: 'Balance', remaining: 7.51, currency: 'CNY' }
        ],
        balance: { amount: 7.51, currency: 'CNY', planStatus: 'expired' }
      }
    ],
    providerOptions: [{ id: 'mimo', label: 'MiMo' }],
    enabledProviderIds: ['mimo'],
    colors: { mimo: '#5daeea' },
    limit: 5
  });

  assert.deepEqual(rows[0].windows.map((window) => window.metric), ['', 'credits']);
  assert.equal(rows[0].windows[0].remainingPercent, 75);
  assert.equal(rows[0].windows[1].remaining, 7.51);
  assert.deepEqual(rows[1].windows.map((window) => [window.metric, window.planStatus]), [
    ['', 'expired'],
    ['credits', '']
  ]);
});

test('MiMo balance without plan data does not synthesize a Token Plan meter', () => {
  const rows = homeLimitAccountsForProviders({
    providers: [{
      provider: 'mimo',
      accountKey: 'mimo-no-plan',
      status: 'ok',
      windows: [{ kind: 'billing', metric: 'credits', label: 'Balance', remaining: 9.61, currency: 'CNY' }],
      balance: {
        amount: 9.61,
        currency: 'CNY',
        planStatus: null,
        planUsed: null,
        planLimit: null,
        planPercent: null
      }
    }],
    providerOptions: [{ id: 'mimo', label: 'MiMo' }],
    enabledProviderIds: ['mimo'],
    colors: { mimo: '#5daeea' },
    limit: 5
  });

  assert.equal(rows.length, 1);
  // Only the balance survives — no Token Plan meter was invented for it.
  assert.deepEqual(rows[0].windows.map((window) => window.metric), ['credits']);
  assert.equal(rows[0].windows[0].remaining, 9.61);
});

test('MiMo empty plan values do not synthesize a Token Plan meter', () => {
  const rows = homeLimitAccounts([
    {
      key: 'mimo-empty-plan',
      providerId: 'mimo',
      name: 'MiMo',
      windows: [{ kind: 'billing', metric: 'credits', label: 'Balance', remaining: 4.83, currency: 'CNY' }],
      balance: {
        amount: 4.83,
        currency: 'CNY',
        planUsed: '',
        planLimit: '',
        planPercent: ''
      }
    }
  ]);

  assert.equal(rows.length, 1);
  // Only the balance survives — no Token Plan meter was invented for it.
  assert.deepEqual(rows[0].windows.map((window) => window.metric), ['credits']);
});

test('MiMo active unused plan keeps a real 100 percent remaining meter', () => {
  const rows = homeLimitAccounts([
    {
      key: 'mimo-active-plan',
      providerId: 'mimo',
      name: 'MiMo',
      windows: [],
      balance: {
        amount: 9.61,
        currency: 'CNY',
        planUsed: 0,
        planLimit: 1000,
        planPercent: 0
      }
    }
  ]);

  assert.equal(rows.length, 1);
  const billing = rows[0].windows.find((window) => window.kind === 'billing');
  assert.ok(billing);
  assert.equal(billing.remainingPercent, 100);
});

test('home limit windows ignore missing percentage values', () => {
  const rows = homeLimitAccounts([
    {
      key: 'missing-meter',
      providerId: 'mimo',
      windows: [{ kind: 'billing', usedPercent: null, remainingPercent: null }]
    }
  ]);

  assert.deepEqual(rows, []);
});

test('homeModelRows returns one-line token shares without cost fields', () => {
  const rows = homeModelRows([
    { name: 'claude-opus-4-8', value: 34_000_000, cost: 21.96, color: '#cc7c5e' },
    { name: 'gpt-5.5', value: 29_800_000, cost: 25.88, color: '#49a3b0' },
    { name: 'cost-only', value: 0, cost: 3.25, color: '#9aa0aa' }
  ], 63_800_000);

  assert.deepEqual(rows, [
    { key: 'claude-opus-4-8', name: 'claude-opus-4-8', value: 34_000_000, share: 34_000_000 / 63_800_000, color: '#cc7c5e' },
    { key: 'gpt-5.5', name: 'gpt-5.5', value: 29_800_000, share: 29_800_000 / 63_800_000, color: '#49a3b0' }
  ]);
  assert.equal(Object.hasOwn(rows[0], 'cost'), false);
});

test('homeToolRows returns top current-period tools with shares', () => {
  const rows = homeToolRows([
    { key: 'codex', name: 'Codex', value: 120, color: '#49a3b0' },
    { key: 'claude', name: 'Claude Code', value: 300, color: '#cc7c5e' },
    { key: 'opencode', name: 'OpenCode', value: 0, color: '#9aa0aa' }
  ], 420, 2);

  assert.deepEqual(rows.map((row) => [row.key, row.value, row.share]), [
    ['claude', 300, 300 / 420],
    ['codex', 120, 120 / 420]
  ]);
});

test('Home Tools moves exact Ollama usage out of Codex while keeping the period total', () => {
  const usageAttributionRowsApi = require('../../src/electron/renderer/usageAttributionRows');
  const { CLIENT_LABELS: clientLabels } = require('../../src/shared/clientCatalog');
  const clientColors = require('../../src/shared/vendorPresentation').vendorColors();
  const sourceRows = vm.runInNewContext(
    `${appFunctions(['periodAttributionRows', 'homeToolSourceRows'])}\nhomeToolSourceRows;`,
    { clientLabels, clientColors, usageAttributionRowsApi, t: (key) => key, formatCost: String }
  );
  const period = {
    totalTokens: 180,
    clients: { codex: 120, claude: 60 },
    sessions: {
      mixed: { client: 'codex', totalTokens: 60, providers: { ollama: 45, openai: 15 } },
      legacy: { client: 'codex', totalTokens: 20, models: { muse: 20 } },
      otherTool: { client: 'claude', totalTokens: 60, providers: { ollama: 60 } }
    }
  };

  const rows = Array.from(homeToolRows(sourceRows(period), period.totalTokens), (row) => [row.key, row.value, row.share]);
  assert.deepEqual(rows, [['codex', 75, 75 / 180], ['claude', 60, 60 / 180], ['ollama', 45, 45 / 180]]);
  const ollama = sourceRows(period).find((row) => row.key === 'ollama');
  assert.equal(ollama.name, 'Ollama');
  assert.equal(ollama.color, clientColors.ollama);
  assert.equal(period.clients.codex, 120);
  assert.equal(period.sessions.mixed.providers.ollama, 45);
  assert.deepEqual(Array.from(sourceRows({ ...period, codexOllamaTokens: 54 }, 50), row => [row.key, row.value]), [
    ['codex', 66], ['claude', 60], ['ollama', 54]
  ]);
  assert.deepEqual(Array.from(sourceRows({ ...period, codexOllamaTokens: 0 }, 50), row => [row.key, row.value]), [
    ['codex', 120], ['claude', 60]
  ]);

  const bounded = {
    totalTokens: 125,
    clients: { codex: 120, ollama: 5 },
    sessions: {
      invalid: { client: 'codex', totalTokens: 90, providers: { ollama: Infinity } },
      oversized: { client: 'codex', totalTokens: 90, providers: { ollama: 150 } }
    }
  };
  assert.deepEqual(Array.from(sourceRows(bounded), (row) => [row.key, row.value]), [['codex', 30], ['ollama', 95]]);
  bounded.sessions.extra = { client: 'codex', totalTokens: 40, providers: { ollama: 40 } };
  assert.deepEqual(Array.from(homeToolRows(sourceRows(bounded), bounded.totalTokens), (row) => [row.key, row.value]), [['ollama', 125]]);

  assert.deepEqual(Array.from(sourceRows({ ...period, sessions: undefined }, 50), (row) => [row.key, row.value]), [
    ['codex', 70], ['claude', 60], ['ollama', 50]
  ]);

  assert.deepEqual(Array.from(sourceRows({ ...period, sessions: undefined }), (row) => [row.key, row.value]), [
    ['codex', 120], ['claude', 60]
  ]);
});

test('the full Tools view splits Ollama across periods and keeps model variants separate', () => {
  const state = { period: 'month', stats: {}, settings: {} };
  const usageAttributionRowsApi = require('../../src/electron/renderer/usageAttributionRows');
  const toolDetailsApi = require('../../src/electron/renderer/toolDetails');
  const source = vm.runInNewContext(
    `${appFunctions(['attributionComponent', 'periodAttributionRows', 'toolRowsForPeriod'])}\ntoolRowsForPeriod;`,
    {
      state, usageAttributionRowsApi, toolDetailsApi,
      clientDisplayPreferencesApi: require('../../src/electron/renderer/clientDisplayPreferences'),
      qoderDisplayApi: require('../../src/electron/renderer/qoderDisplay'),
      KNOWN_CLIENTS: ['codex', 'claude', 'ollama'],
      clientLabels: { codex: 'Codex', claude: 'Claude', ollama: 'Ollama' },
      clientColors: { default: '#888', ollama: '#aaa' },
      t: (key) => key, formatCost: String
    }
  );
  const period = {
    totalTokens: 180, costUsd: 6, clients: { codex: 120, claude: 60 },
    clientCosts: { codex: 4, claude: 2 }, clientCacheReads: { codex: 33, claude: 13 },
    codexOllamaTokens: 45, codexOllamaModels: { muse: 40, 'muse-text-only': 5 },
    clientModels: { codex: { muse: 40, 'muse-text-only': 5, hosted: 75 } }
  };

  for (const key of ['today', 'month', 'allTime', 'last7']) {
    state.period = key;
    const rows = source(period);
    assert.deepEqual(Array.from(rows, (row) => [row.key, row.value]), [
      ['codex', 75], ['claude', 60], ['ollama', 45]
    ]);
    assert.equal(rows[0].cost, 4);
    assert.equal(rows[0].costIncludesOllama, true);
    assert.equal(rows[0].cacheReadTokens, undefined);
    assert.equal(rows[1].cacheReadTokens, 13);
    assert.equal(rows[2].costUnavailable, true);
    assert.deepEqual(Array.from(rows[0].modelRows, (row) => [row.key, row.value]), [['hosted', 75]]);
    assert.deepEqual(Array.from(rows[2].modelRows, (row) => [row.key, row.value]), [['muse', 40], ['muse-text-only', 5]]);
  }
  assert.equal(period.clients.codex, 120);
  const partial = source({ ...period, codexOllamaModels: { muse: 40 } });
  assert.equal(partial[0].modelRows.length, 0);
  assert.deepEqual(Array.from(partial[2].modelRows, (row) => [row.key, row.value]), [['muse', 40], ['__unattributed', 5]]);
  const { projectModelAliasStats } = require('../../src/electron/modelAliasPresentation');
  const withAliases = projectModelAliasStats({ periods: { month: period } }, {
    muse: 'Muse display label', hosted: 'muse'
  }).periods.month;
  assert.equal(withAliases.clientModels.codex.muse, 75);
  const projected = source(withAliases);
  assert.deepEqual(Array.from(projected[2].modelRows, (row) => [row.key, row.value]), [['muse', 40], ['muse-text-only', 5]]);
  assert.deepEqual(Array.from(projected[0].modelRows, (row) => [row.key, row.value]), [['hosted', 75]]);

  const existingOllama = source({
    ...period, costUsd: 7, clientCosts: { ...period.clientCosts, ollama: 1 },
    clientModelCosts: { ollama: { 'other-runtime-model': 1 } }
  }).find((row) => row.key === 'ollama');
  assert.equal(existingOllama.cost, 1);
  assert.equal(existingOllama.costUnavailable, false);
  assert.deepEqual(Array.from(existingOllama.modelRows, (row) => [row.key, row.value, row.cost]), [
    ['muse', 40, 0], ['muse-text-only', 5, 0], ['other-runtime-model', 0, 1]
  ]);
  assert.deepEqual(Array.from(source({ ...period, codexOllamaTokens: 0 }), (row) => row.key), ['codex', 'claude']);
  assert.deepEqual(Array.from(source({ ...period, codexOllamaTokens: undefined }), (row) => row.key), ['codex', 'claude']);
});

test('Home retains the source mark for fully attributed unknown usage', () => {
  const rows = homeModelRows([
    { key: 'unknown', name: 'unknown', value: 200, color: '#49a3b0', modelSource: 'codex' }
  ], 200);
  assert.equal(rows[0].modelSource, 'codex');
  assert.equal(rows[0].name, 'unknown');
});

test('homeDeviceRows uses display names, skips empty devices, and sorts by usage', () => {
  const rows = homeDeviceRows([
    { deviceId: 'remote-stale', hostname: 'Old PC', stale: true, periods: { today: { totalTokens: 900 } } },
    { deviceId: 'empty', displayName: 'Empty Device', stale: false, periods: { today: { totalTokens: 0 } } },
    { deviceId: 'local', displayName: 'macbook-m5', hostname: 'Javiss-MacBook-Air.local', stale: false, periods: { today: { totalTokens: 100 } } },
    { deviceId: 'remote-fresh', displayName: 'studio', hostname: 'Studio.local', stale: false, periods: { today: { totalTokens: 500 } } }
  ], { localDeviceId: 'local', period: 'today', limit: 3 });

  assert.deepEqual(rows.map((row) => [row.key, row.name, row.value, row.isLocal, row.isStale]), [
    ['remote-stale', 'remote-stale', 900, false, true],
    ['remote-fresh', 'studio', 500, false, false],
    ['local', 'macbook-m5', 100, true, false]
  ]);
});

test('homeLimitAccountsForProviders keeps provider order and filters hidden providers', () => {
  const rows = homeLimitAccountsForProviders({
    providers: [
      { provider: 'codex', windows: [{ kind: 'session', usedPercent: 40 }] },
      { provider: 'opencode', windows: [{ kind: 'session', usedPercent: 90 }] }
    ],
    providerOptions: [
      { id: 'opencode', label: 'OpenCode' },
      { id: 'codex', label: 'Codex' }
    ],
    enabledProviderIds: ['opencode', 'codex'],
    hiddenProviderIds: ['opencode'],
    colors: { codex: '#49a3b0', opencode: '#9aa0aa' },
    limit: 5
  });

  assert.equal(rows.length, 1);
  assert.equal(rows[0].providerId, 'codex');
  assert.equal(rows[0].name, 'Codex');
});

test('Home retains each account plan through quota sorting without borrowing another account plan', () => {
  const presentation = require('../../src/electron/renderer/limits/providerPresentation');
  const rows = homeLimitAccountsForProviders({
    providers: [
      { provider: 'codex', accountEmail: 'pro@example.com', planLabel: 'Pro 200', windows: [{ kind: 'weekly', remainingPercent: 93 }] },
      { provider: 'codex', accountEmail: 'plus@example.com', planLabel: 'Plus', windows: [{ kind: 'weekly', remainingPercent: 30 }] },
      { provider: 'zed', planLabel: 'Zed Student', windows: [{ kind: 'monthly', remainingPercent: 60 }] },
      { provider: 'claude', windows: [{ kind: 'session', remainingPercent: 70 }] }
    ],
    providerOptions: [{ id: 'codex', label: 'Codex' }, { id: 'zed', label: 'Zed' }, { id: 'claude', label: 'Claude' }],
    enabledProviderIds: ['codex', 'zed', 'claude'],
    limit: 4,
    accountName: (provider) => provider.accountEmail || provider.provider,
    accountPlan: (provider) => presentation.limitProviderPlanDisplayLabel(provider, provider.planLabel)
  });
  assert.deepEqual(rows.map((row) => [row.name, row.plan]), [
    ['plus@example.com', 'Plus'], ['zed', 'Student'], ['claude', ''], ['pro@example.com', 'Pro 200']
  ]);
});

test('homeLimitAccountsForProviders can preserve configured provider order over remaining quota', () => {
  const rows = homeLimitAccountsForProviders({
    providers: [
      { provider: 'grok', windows: [{ kind: 'billing', label: 'Monthly', remainingPercent: 100 }] },
      { provider: 'claude', windows: [{ kind: 'weekly', remainingPercent: 50 }] }
    ],
    providerOptions: [
      { id: 'grok', label: 'Grok' },
      { id: 'claude', label: 'Claude' }
    ],
    enabledProviderIds: ['grok', 'claude'],
    colors: { grok: '#9aa0aa', claude: '#cc7c5e' },
    limit: 3,
    sort: 'configured'
  });

  assert.deepEqual(rows.map((row) => row.providerId), ['grok', 'claude']);
});

test('homeLimitAccountsForProviders preserves per-account adapter visuals', () => {
  const rows = homeLimitAccountsForProviders({
    providers: [{
      provider: 'thirdparty',
      adapterId: 'sub2api',
      windows: [{ kind: 'billing', metric: 'credits', remaining: 12.5, currency: 'USD' }]
    }],
    providerOptions: [{ id: 'thirdparty', label: 'Third-party APIs' }],
    enabledProviderIds: ['thirdparty'],
    colors: { thirdparty: '#8090A6' },
    accountColor: (provider, _id, fallback) => provider.adapterId === 'sub2api' ? '#39D9E7' : fallback,
    accountIcon: (provider) => provider.adapterId
  });

  assert.equal(rows[0].color, '#39D9E7');
  assert.equal(rows[0].iconId, 'sub2api');
});

test('homeTrendSummary returns the peak value and real date anchors', () => {
  const summary = homeTrendSummary([
    { date: '2026-05-07', tokens: 20 },
    { date: '2026-05-23', tokens: 80 },
    { date: '2026-06-20', tokens: 40 }
  ]);

  assert.deepEqual(summary, {
    peak: 80,
    dates: ['2026-05-07', '2026-05-23', '2026-06-20']
  });
});

test('homeActivityWheelRoute lets vertical wheel gestures continue to Home scrolling', () => {
  assert.equal(homeActivityWheelRoute({ deltaX: 2, deltaY: 40 }), 'home-vertical');
  assert.equal(homeActivityWheelRoute({ deltaX: 40, deltaY: 2 }), 'activity-horizontal');
  assert.equal(homeActivityWheelRoute({ deltaX: 0, deltaY: 40, shiftKey: true }), 'activity-horizontal');
});

test('homeActivityScrollTarget pins to the newest (right) edge while following the end', () => {
  // Laid out and overflowing: follow-end lands on the far right.
  assert.equal(homeActivityScrollTarget({ scrollWidth: 700, clientWidth: 300, followEnd: true, savedLeft: null }), 400);
  // Not laid out yet (scrollWidth === clientWidth) → max 0, target 0, but the
  // ResizeObserver re-applies once layout settles, so this is only transient.
  assert.equal(homeActivityScrollTarget({ scrollWidth: 300, clientWidth: 300, followEnd: true, savedLeft: null }), 0);
});

test('homeActivityScrollTarget restores and clamps a saved user position', () => {
  assert.equal(homeActivityScrollTarget({ scrollWidth: 700, clientWidth: 300, followEnd: false, savedLeft: 180 }), 180);
  // A saved offset wider than the current max is clamped, never overshoots.
  assert.equal(homeActivityScrollTarget({ scrollWidth: 700, clientWidth: 300, followEnd: false, savedLeft: 999 }), 400);
  // followEnd false with no saved offset falls back to the end.
  assert.equal(homeActivityScrollTarget({ scrollWidth: 700, clientWidth: 300, followEnd: false, savedLeft: null }), 400);
});

test('homeActivityScrollRecord ignores measurements taken before layout settles', () => {
  // No overflow yet (or panel hidden) → null, so a bogus 0 never overwrites state.
  assert.equal(homeActivityScrollRecord({ scrollLeft: 0, scrollWidth: 300, clientWidth: 300 }), null);
  assert.equal(homeActivityScrollRecord({ scrollLeft: 0, scrollWidth: 0, clientWidth: 0 }), null);
});

test('homeActivityScrollRecord captures a user scroll and whether it sits at the end', () => {
  assert.deepEqual(homeActivityScrollRecord({ scrollLeft: 180, scrollWidth: 700, clientWidth: 300 }), {
    scrollLeft: 180,
    followEnd: false
  });
  // At (or within 2px of) the far right → keep following the newest column.
  assert.deepEqual(homeActivityScrollRecord({ scrollLeft: 400, scrollWidth: 700, clientWidth: 300 }), {
    scrollLeft: 400,
    followEnd: true
  });
  assert.deepEqual(homeActivityScrollRecord({ scrollLeft: 399, scrollWidth: 700, clientWidth: 300 }), {
    scrollLeft: 399,
    followEnd: true
  });
});

test('pickHomeHistory prefers the full-year homeHistory when it has days', () => {
  assert.equal(pickHomeHistory(historyWithDays, { daily: [{ date: '2026-06-02', tokens: 5 }] }), historyWithDays);
});

test('pickHomeHistory falls back to the preview rather than shadowing it with an empty homeHistory', () => {
  // The #39 regression: a cold-start fetch that raced the collector cached an empty
  // homeHistory, which then hid the (now populated) stats preview behind `||`.
  const preview = { daily: [{ date: '2026-06-02', tokens: 5 }] };
  assert.equal(pickHomeHistory(emptyHistory, preview), preview);
  assert.equal(pickHomeHistory(null, preview), preview);
});

test('pickHomeHistory returns an empty-daily shape when both sources are empty', () => {
  assert.deepEqual(pickHomeHistory(null, null), { daily: [] });
  assert.equal(pickHomeHistory(emptyHistory, emptyHistory), emptyHistory);
});

test('patchDailyToday overwrites the frozen today bucket with the live headline total', () => {
  const daily = [
    { date: '2026-07-06', tokens: 200, cost: 2 },
    { date: '2026-07-07', tokens: 61_500_000, cost: 490 } // stale one-shot snapshot
  ];
  const patched = patchDailyToday(daily, '2026-07-07', 61_700_000, 492.5);
  const patchedToday = patched.find((d) => d.date === '2026-07-07');
  assert.equal(patchedToday.tokens, 61_700_000);
  assert.equal(patchedToday.cost, 492.5); // cost drives the heatmap intensity, patch it too
  assert.equal(patched.find((d) => d.date === '2026-07-06').tokens, 200); // past days untouched
  assert.equal(patched.length, 2);
  assert.equal(daily[1].tokens, 61_500_000); // input not mutated
});

test('patchDailyToday appends today with live cost so its heatmap cell is not empty', () => {
  const daily = [{ date: '2026-07-06', tokens: 200, cost: 2 }];
  const patched = patchDailyToday(daily, '2026-07-07', 61_700_000, 492.5);
  assert.equal(patched.length, 2);
  const appended = patched[patched.length - 1];
  assert.equal(appended.date, '2026-07-07');
  assert.equal(appended.tokens, 61_700_000);
  assert.equal(appended.cost, 492.5); // intensity uses cost — a 0 here renders today as empty
});

test('patchDailyToday replaces stale unpriced coverage with the live today value', () => {
  const daily = [{ date: '2026-07-07', tokens: 100, cost: 1, unpricedTokens: 20 }];
  const patched = patchDailyToday(daily, '2026-07-07', 120, 1.5, 0);
  assert.equal(patched[0].unpricedTokens, undefined);
  const unpriced = patchDailyToday(daily, '2026-07-07', 120, 1.5, 30);
  assert.equal(unpriced[0].unpricedTokens, 30);
  assert.equal(daily[0].unpricedTokens, 20);
});

test('renderHomeTrendsModule preserves long-range Activity and peak', () => {
  const rendererSource = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/app.js'), 'utf8');
  const match = rendererSource.match(/function renderHomeTrendsModule\(\) \{([\s\S]*?)\n\}\n\nfunction renderHome/);
  assert.ok(match, 'renderHomeTrendsModule exists');
  assert.match(match[1], /patchDailyToday\(/);
  assert.match(match[1], /rollingYearHeatmap\(/);
  assert.match(match[1], /clampDaily\(points, 45\)/);
  assert.match(match[1], /longRangePeakDayTokens\(/);
  assert.doesNotMatch(match[1], /activityStatsForPeriod\(/);
});

test('Home peak uses the freshest maximum across retained and live daily data', () => {
  assert.equal(longRangePeakDayTokens({
    historySummary: { peakDayTokens: 999 },
    daily: [{ tokens: 100 }, { tokens: 200 }]
  }), 999);
  assert.equal(longRangePeakDayTokens({
    historySummary: { peakDayTokens: 100 },
    daily: [{ tokens: 200 }]
  }), 200);
  assert.equal(longRangePeakDayTokens({
    historySummary: {},
    daily: [{ tokens: 100 }, { tokens: 200 }]
  }), 200);
});

test('Trends preserves its long-range chart while selecting range stats', () => {
  const rendererSource = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/app.js'), 'utf8');
  const match = rendererSource.match(/function renderTrends\(\) \{([\s\S]*?)\n\}\n\nfunction viewLabelById/);
  assert.ok(match, 'renderTrends exists');
  assert.match(match[1], /selectPreviewSeries\(preview, fixed\?\.status === 'ready' \? 'allTime' : state\.period\)/);
  assert.match(match[1], /activityStatsForPeriod\(/);
});

test('Activity keeps long-term day and streak stats while range-shaping time and peak', () => {
  const fixedSnapshot = {
    status: 'ready',
    summary: { activeDays: 4, currentStreak: 4, activeTimeMs: 3600000, peakDayTokens: 80 }
  };
  assert.deepEqual(activityStatsForPeriod({
    period: 'last7',
    fixedSnapshot,
    historySummary: { activeDays: 119, currentStreak: 87, activeTimeMs: 999, peakDayTokens: 999 }
  }), {
    activeDays: 119,
    currentStreak: 87,
    activeTimeMs: 3600000,
    peakDayTokens: 80
  });
});

test('native DAY and MONTH activity time and peak follow their calendar range', () => {
  const daily = [
    { date: '2026-07-31', tokens: 90, activeTimeMs: 9000 },
    { date: '2026-08-11', tokens: 40, activeTimeMs: 4000 },
    { date: '2026-08-12', tokens: 70, activeTimeMs: 7000 }
  ];
  const historySummary = { activeDays: 120, currentStreak: 8, activeTimeMs: 20000, peakDayTokens: 90 };
  assert.deepEqual(activityStatsForPeriod({
    period: 'today', daily, historySummary, todayKey: '2026-08-12'
  }), { activeDays: 120, currentStreak: 8, activeTimeMs: 7000, peakDayTokens: 70 });
  assert.deepEqual(activityStatsForPeriod({
    period: 'month', daily, historySummary, todayKey: '2026-08-12'
  }), { activeDays: 120, currentStreak: 8, activeTimeMs: 11000, peakDayTokens: 70 });
});

test('loadHomeHistory wires the bounded retry through a timer, not a render', () => {
  const rendererSource = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/app.js'), 'utf8');
  const match = rendererSource.match(/async function loadHomeHistory\(\) \{([\s\S]*?)\n\}/);
  assert.ok(match, 'loadHomeHistory exists');
  const body = match[1];
  assert.match(body, /shouldRetryHomeHistory\(/, 'retry decision is delegated to the guarded predicate');
  assert.match(body, /setTimeout\(/, 'the retry is timer-driven so it cannot re-enter on every render');
  assert.match(body, /homeHistoryRetries \+= 1/, 'the retry counter advances toward the cap');
  assert.match(body, /homeHistoryRetrySignature !== requestSignature[\s\S]*?homeHistoryRetries = 0/, 'a new signature receives a fresh retry budget');
  assert.match(body, /homeHistoryLoadedSignature === requestSignature/, 'stale display history cannot suppress a retry');
});

test('historyPreviewKey is empty for no days and changes as the daily tail moves', () => {
  assert.equal(historyPreviewKey(null), '');
  assert.equal(historyPreviewKey(emptyHistory), '');
  const key = historyPreviewKey(historyWithDays);
  assert.notEqual(key, '');
  assert.equal(historyPreviewKey(historyWithDays), key); // stable for the same data
  assert.notEqual(historyPreviewKey({ daily: [{ date: '2026-06-02', tokens: 99 }] }), key);
});

test('homeHistorySignature prefers the revision and falls back to the whole preview', () => {
  assert.equal(homeHistorySignature({ historyRevision: 'abc123', historyPreview: historyWithDays }), 'abc123');
  // An older hub that predates revisions falls back to the full preview, mirroring
  // main's statsHistoryRevision, so any field change moves the signature.
  assert.equal(
    homeHistorySignature({ historyPreview: historyWithDays }),
    JSON.stringify(historyWithDays)
  );
  assert.equal(homeHistorySignature(null), '');
  assert.equal(homeHistorySignature({ historyRevision: '   ' , historyPreview: emptyHistory }), '');
});

test('homeHistorySignature (revision-less) moves on a non-tail change the tail key would miss', () => {
  // The daily tail (length:lastDate:lastTokens) is identical across these, but an
  // earlier day's cost/tokens and a monthly total differ — a backfill of an older
  // day. Home must still invalidate, which the tail key could not detect.
  const base = { daily: [{ date: '2026-06-01', tokens: 0, cost: 0 }, { date: '2026-06-02', tokens: 10, cost: 1 }], monthly: [{ month: '2026-06', tokens: 10 }], summary: {} };
  const backfilled = { daily: [{ date: '2026-06-01', tokens: 500, cost: 5 }, { date: '2026-06-02', tokens: 10, cost: 1 }], monthly: [{ month: '2026-06', tokens: 510 }], summary: {} };
  assert.equal(historyPreviewKey(base), historyPreviewKey(backfilled)); // tail key is blind to it
  assert.notEqual(
    homeHistorySignature({ historyPreview: base }),
    homeHistorySignature({ historyPreview: backfilled })
  );
});

test('shouldFetchHomeHistory fetches on the first request', () => {
  assert.equal(shouldFetchHomeHistory({ requested: false, stats: null }), true);
});

test('shouldFetchHomeHistory refetches when an empty result raced the collector', () => {
  // Requested once during the race (no stats yet → lastSignature ''), but stats now
  // show history exists — fetch again instead of sticking on the empty result.
  assert.equal(shouldFetchHomeHistory({
    requested: true, stats: { historyRevision: 'rev-1' }, lastSignature: ''
  }), true);
});

test('shouldFetchHomeHistory does not refetch against the history it already tried', () => {
  // A failed/empty full-history fetch must not loop: loadHomeHistory's finally always
  // re-renders Home, so refetching the same history state would spin the IPC path.
  assert.equal(shouldFetchHomeHistory({
    requested: true, stats: { historyRevision: 'rev-1' }, lastSignature: 'rev-1'
  }), false);
});

test('shouldFetchHomeHistory refetches once the collector produces a newer history (#177)', () => {
  // Home used to freeze the first non-empty snapshot for the whole renderer session, so
  // a snapshot taken before midnight kept rendering yesterday at its startup value until
  // the app was restarted. Holding data must not block a refetch any more.
  assert.equal(shouldFetchHomeHistory({
    requested: true, stats: { historyRevision: 'rev-2' }, lastSignature: 'rev-1'
  }), true);
  // Same for a revision-less hub, via the preview tail fallback.
  assert.equal(shouldFetchHomeHistory({
    requested: true,
    stats: { historyPreview: { daily: [{ date: '2026-06-02', tokens: 42 }] } },
    lastSignature: historyPreviewKey(historyWithDays)
  }), true);
});

test('shouldRetryHomeHistory retries a failed first load when the preview has days', () => {
  // Account has history but no current activity, so its revision never moves; a
  // transient first-load failure must still recover without waiting for a real change.
  assert.equal(shouldRetryHomeHistory({ loadedDays: false, previewHasDays: true, retries: 0, maxRetries: 3 }), true);
  assert.equal(shouldRetryHomeHistory({ loadedDays: false, previewHasDays: true, retries: 2, maxRetries: 3 }), true);
});

test('shouldRetryHomeHistory stops at the cap and after a success', () => {
  assert.equal(shouldRetryHomeHistory({ loadedDays: false, previewHasDays: true, retries: 3, maxRetries: 3 }), false);
  assert.equal(shouldRetryHomeHistory({ loadedDays: true, previewHasDays: true, retries: 0, maxRetries: 3 }), false);
});

test('shouldRetryHomeHistory never retries a genuinely zero-usage account (#39)', () => {
  // No preview days means there is nothing to load, so retrying would just poll — and
  // could reintroduce the render→fetch loop. Suppress it regardless of the counter.
  assert.equal(shouldRetryHomeHistory({ loadedDays: false, previewHasDays: false, retries: 0, maxRetries: 3 }), false);
});

test('homeHistoryFetchOutcome does not mistake stale display history for a successful request', () => {
  // The rejected request produced no value. Passing the old snapshot here proves
  // that it cannot make this attempt look loaded merely because it still has days.
  assert.deepEqual(homeHistoryFetchOutcome({
    resolved: false,
    history: historyWithDays,
    previewHasDays: true
  }), { loadedDays: false, accepted: false });
});

test('homeHistoryFetchOutcome preserves stale history across a raced empty result', () => {
  assert.deepEqual(homeHistoryFetchOutcome({
    resolved: true,
    history: emptyHistory,
    previewHasDays: true
  }), { loadedDays: false, accepted: false });
  assert.deepEqual(homeHistoryFetchOutcome({
    resolved: true,
    history: historyWithDays,
    previewHasDays: true
  }), { loadedDays: true, accepted: true });
});

test('homeHistoryFetchOutcome accepts an empty result for a zero-usage account', () => {
  assert.deepEqual(homeHistoryFetchOutcome({
    resolved: true,
    history: emptyHistory,
    previewHasDays: false
  }), { loadedDays: false, accepted: true });
});

test('shouldFetchHomeHistory never polls a zero-usage account', () => {
  // Requested once, still nothing to identify a history by — don't poll on every render.
  assert.equal(shouldFetchHomeHistory({ requested: true, stats: { historyPreview: emptyHistory } }), false);
  assert.equal(shouldFetchHomeHistory({ requested: true, stats: null }), false);
});

test('Home carries credits windows through as money, not a percentage', () => {
  const [row] = homeLimitAccounts([{
    key: 'thirdparty:0',
    providerId: 'thirdparty',
    name: 'production',
    windows: [{
      kind: 'billing',
      metric: 'credits',
      label: 'Balance',
      remaining: 25,
      currency: 'USD',
      used: 75,
      limit: 100,
      usedPercent: 75,
      remainingPercent: 25
    }]
  }]);

  const [window] = row.windows;
  assert.equal(window.metric, 'credits');
  assert.equal(window.remaining, 25);
  assert.equal(window.currency, 'USD');
});

test('Home no longer synthesizes a balance window for DeepSeek', () => {
  const [row] = homeLimitAccounts([{
    key: 'deepseek',
    providerId: 'deepseek',
    name: 'DeepSeek',
    windows: [{
      kind: 'billing',
      metric: 'credits',
      label: 'Balance',
      remaining: 4,
      currency: 'CNY'
    }],
    balance: { amount: 4, currency: 'CNY', monthSpend: 0 }
  }]);

  assert.equal(row.windows.length, 1);
  assert.equal(row.windows[0].kind, 'billing');
  assert.equal(row.windows[0].metric, 'credits');
  assert.equal(row.windows[0].remaining, 4);
});

test('Home shows WorkBuddy credits through the shared credits contract', () => {
  const [row] = homeLimitAccounts([{
    key: 'workbuddy',
    providerId: 'workbuddy',
    name: 'WorkBuddy',
    windows: [{
      kind: 'billing',
      label: 'Credits',
      metric: 'credits',
      currency: 'CREDITS',
      remaining: 1069.59,
      limit: 1650,
      used: 580.41,
      usedPercent: 35.176,
      remainingPercent: 64.824
    }],
    balance: { amount: 1069.59, currency: 'CREDITS' }
  }]);

  assert.equal(row.windows.length, 1);
  assert.deepEqual(row.windows[0], {
    kind: 'billing',
    metric: 'credits',
    label: 'Credits',
    remainingPercent: 64.824,
    remaining: 1069.59,
    currency: 'CREDITS',
    resetsAt: undefined,
    resetDescription: '',
    value: '',
    planStatus: '',
    showMeter: true,
    detail: ''
  });
});

test('Home bars a MiMo lane by lane, so all readings stay on their own bar', () => {
  // Home is handed one entry per wire row, so each lane's readings keep a bar.
  const rows = homeLimitAccounts([
    {
      key: 'mimo:console',
      providerId: 'mimo',
      name: 'Console',
      windows: [
        { kind: 'billing', label: 'Token Plan', usedPercent: 20, remainingPercent: 80 },
        { kind: 'billing', metric: 'credits', label: 'Balance', remaining: 9.95, currency: 'CNY' }
      ],
      balance: { amount: 9.95, currency: 'CNY', monthSpend: 0 }
    },
    {
      key: 'mimo:membership',
      providerId: 'mimo',
      name: 'Desktop Membership',
      windows: [{ kind: 'weekly', usedPercent: 22, remainingPercent: 78 }]
    }
  ]);

  assert.deepEqual(rows.map((row) => row.windows.map((window) => [window.label, window.metric])), [
    [['weekly', '']],
    [['Token Plan', ''], ['Balance', 'credits']]
  ]);
  assert.deepEqual(rows.map((row) => [row.key, row.windows.map((window) => window.remainingPercent)]), [
    ['mimo:membership', [78]], ['mimo:console', [80, 100]]
  ]);
  assert.equal(rows[1].windows[1].remaining, 9.95);
});

test('Home shows a MiMo token plan and balance side by side', () => {
  const [row] = homeLimitAccounts([{
    key: 'mimo',
    providerId: 'mimo',
    name: 'MiMo',
    windows: [
      { kind: 'billing', label: 'Token Plan', usedPercent: 22, remainingPercent: 78 },
      { kind: 'billing', metric: 'credits', label: 'Balance', remaining: 12.5, currency: 'CNY' }
    ],
    balance: { amount: 12.5, currency: 'CNY', monthSpend: 0 }
  }]);

  assert.equal(row.windows.length, 2);
  assert.equal(row.windows[0].label, 'Token Plan');
  assert.equal(row.windows[0].remainingPercent, 78);
  assert.equal(row.windows[1].metric, 'credits');
  assert.equal(row.windows[1].remaining, 12.5);
});

test('Home sorts a nearly drained balance ahead of a healthy percentage quota', () => {
  const rows = homeLimitAccounts([
    {
      key: 'claude',
      providerId: 'claude',
      name: 'Claude',
      windows: [{ kind: 'session', usedPercent: 8, remainingPercent: 92 }]
    },
    {
      key: 'deepseek',
      providerId: 'deepseek',
      name: 'DeepSeek',
      windows: [{ kind: 'billing', metric: 'credits', label: 'Balance', remaining: 1, currency: 'CNY' }],
      balance: { amount: 1, currency: 'CNY', monthSpend: 99 }
    }
  ]);

  // 1 / (1 + 99) = 1% remaining, so DeepSeek must sort first.
  assert.equal(rows[0].key, 'deepseek');
  assert.equal(rows[1].key, 'claude');
});

test('Home drops the rows unchecked on a provider\'s usage-item list, MiMo\'s synthesized plan included', () => {
  const usageItems = require('../../src/shared/limits/usageItems');
  const hidden = {
    claude: [usageItems.limitWindowKey({ kind: 'weekly', label: 'Weekly' })],
    mimo: [usageItems.limitWindowKey({ kind: 'billing', label: 'Token Plan' })]
  };
  const rows = homeLimitAccountsForProviders({
    providers: [
      { provider: 'claude', windows: [
        { kind: 'session', label: 'Session', remainingPercent: 80 },
        { kind: 'weekly', label: 'Weekly', remainingPercent: 10 }
      ] },
      { provider: 'mimo', balance: { amount: 3, currency: 'USD', planUsed: 20, planLimit: 100 }, windows: [
        { kind: 'billing', metric: 'credits', label: 'Balance', remaining: 3, currency: 'USD' }
      ] }
    ],
    providerOptions: [{ id: 'claude', label: 'Claude' }, { id: 'mimo', label: 'MiMo' }],
    enabledProviderIds: ['claude', 'mimo'],
    limit: 5,
    isWindowHidden: (providerId, window) => usageItems.isLimitWindowHidden(hidden, providerId, window)
  });
  const byProvider = Object.fromEntries(rows.map((row) => [row.providerId, row.windows.map((window) => window.label)]));
  assert.deepEqual(byProvider.claude, ['Session']);
  assert.deepEqual(byProvider.mimo, ['Balance']);
});

test('Home displays Codex credits without inferring a quota percentage and respects hiding credits', () => {
  const usageItems = require('../../src/shared/limits/usageItems');
  const codexProvider = {
    provider: 'codex',
    windows: [
      { kind: 'session', label: 'Session', remainingPercent: 85 },
      { kind: 'weekly', label: 'Weekly', remainingPercent: 60 },
      { kind: 'billing', metric: 'credits', label: 'Credits', remaining: 0, currency: 'CREDITS', showMeter: false }
    ]
  };
  const [shown] = homeLimitAccountsForProviders({
    providers: [codexProvider],
    providerOptions: [{ id: 'codex', label: 'Codex' }],
    enabledProviderIds: ['codex'],
    limit: 5
  });
  assert.equal(shown.lowestRemaining, 60, 'zero top-up credits must not fabricate an exhausted 0% quota');
  const credits = shown.windows.find((window) => window.metric === 'credits');
  assert.equal(credits.remaining, 0);
  assert.equal(credits.currency, 'CREDITS');
  assert.equal(credits.remainingPercent, null);
  assert.equal(credits.showMeter, false);

  const [hidden] = homeLimitAccountsForProviders({
    providers: [codexProvider],
    providerOptions: [{ id: 'codex', label: 'Codex' }],
    enabledProviderIds: ['codex'],
    limit: 5,
    isWindowHidden: (providerId, window) => usageItems.isLimitWindowHidden({ codex: ['credits'] }, providerId, window)
  });
  assert.deepEqual(hidden.windows.map((window) => window.label), ['Session', 'Weekly']);

  const [unlimited] = homeLimitAccountsForProviders({
    providers: [{
      provider: 'codex',
      windows: [{ kind: 'billing', metric: 'credits', label: 'Credits', detail: 'Unlimited', currency: 'CREDITS', showMeter: false }]
    }],
    providerOptions: [{ id: 'codex', label: 'Codex' }],
    enabledProviderIds: ['codex'],
    limit: 5
  });
  assert.equal(unlimited.windows.length, 1);
  assert.equal(unlimited.windows[0].detail, 'Unlimited');
  assert.equal(unlimited.windows[0].remainingPercent, null);
});

test('Home withholds a year count until full history is available', () => {
  assert.deepEqual(homeActiveDaysPresentation({
    summary: { activeDays: 450, activeDaysComplete: false },
    cells: [{ tokens: 10 }], rollingComplete: false
  }), { window: 'year', count: null });
  assert.deepEqual(homeActiveDaysPresentation({
    summary: { activeDays: 450, activeDaysComplete: true },
    cells: [], rollingComplete: false
  }), { window: 'all', count: 450 });
});

test('Home renders lifetime-only activity and never labels the preview as a full year', () => {
  const app = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/app.js'), 'utf8');
  const start = app.indexOf('function renderHomeTrendsModule()');
  const end = app.indexOf('  const activityScroll =', start);
  const renderHeader = `${app.slice(start, end)}return module;\n}`;
  const overview = require('../../src/electron/renderer/homeOverview');
  const charts = require('../../src/electron/renderer/usageCharts');
  const context = {
    window: { TokenMonitorUsageCharts: charts }, homeOverviewApi: overview,
    dailyWithHeatIntensity: rows => rows,
    currentLocale: () => 'en',
    compactMonthLabel: label => label,
    document: { createElement: () => ({ append() {} }) },
    t: (key, vars) => vars ? `${key}:${vars.count}` : key,
    homeModuleShell: (_id, _title, _settings, label = '') => ({ module: { label }, body: { append() {} } })
  };
  const state = context.state = {
    settings: {}, stats: { historyRevision: 'current', historyPreview: {
      daily: [], summary: { activeDays: 42, activeDaysComplete: true }
    } }
  };
  vm.createContext(context);
  vm.runInContext(renderHeader, context);
  const render = () => vm.runInContext('renderHomeTrendsModule()', context).label;
  assert.equal(render(), 'home.activeDays:42');
  state.stats.historyPreview = {
    daily: [{ date: charts.localDayKey(), tokens: 10 }],
    summary: { activeDays: 42, activeDaysComplete: false }
  };
  assert.equal(render(), '', 'preview alone cannot prove the annual count');
  state.homeHistory = { daily: state.stats.historyPreview.daily };
  state.homeHistoryLoadedSignature = 'old';
  assert.equal(render(), '', 'an older full-history response is not current evidence');
  state.homeHistoryLoadedSignature = 'current';
  state.stats.periods = { today: { totalTokens: 10 } };
  assert.equal(render(), 'home.activeDaysYear:1');
});

test('Home limit account keys follow account identity across provider reorder', () => {
  const accounts = ['one', 'two'].map(accountKey => ({ provider: 'codex', accountKey,
    windows: [{ kind: 'session', remainingPercent: 50 }] }));
  const options = { providerOptions: [{ id: 'codex', label: 'Codex' }], sort: 'configured' };
  const before = homeLimitAccountsForProviders({ ...options, providers: accounts });
  const after = homeLimitAccountsForProviders({ ...options, providers: [...accounts].reverse() });
  assert.deepEqual(before.map(row => row.key), ['codex:one', 'codex:two']);
  assert.deepEqual(after.map(row => row.key), ['codex:two', 'codex:one']);
});

test('homeLimitAccounts lists every window for the row layout and keeps the classic two-window pick', () => {
  const account = {
    key: 'claude:0', providerId: 'claude', name: 'Claude', color: '#d97757',
    windows: [
      { kind: 'weekly', remainingPercent: 70 },
      { kind: 'session', remainingPercent: 40 },
      { kind: 'weekly', label: 'Fable', remainingPercent: 90 }
    ]
  };
  const rows = homeLimitAccounts([account]);
  assert.equal(rows[0].windows.length, 3, 'rows show every window');
  const classic = homeLimitAccounts([account], 3, { compact: true });
  assert.deepEqual(classic[0].windows.map((window) => window.remainingPercent), [40, 70], 'classic layouts keep the shortest two');
});

test('Home lists Antigravity disabled grouped lanes without a meter, like the Limits page', () => {
  const lane = (kind, label, remainingPercent, extra = {}) => ({ kind, label, remainingPercent, resetsAt: '2026-10-06T00:00:00Z', ...extra });
  const windows = [
    lane('session', 'Gemini 5-hour', 64),
    lane('session', 'Claude/GPT 5-hour', null, { showMeter: false }),
    lane('weekly', 'Claude/GPT weekly', null, { showMeter: false })
  ];
  const [row] = homeLimitAccounts([{ providerId: 'antigravity', windows }]);
  assert.deepEqual(row.windows.map((window) => [window.label, window.remainingPercent, window.showMeter]), [
    ['Gemini 5-hour', 64, true],
    ['Claude/GPT 5-hour', null, false],
    ['Claude/GPT weekly', null, false]
  ]);
  // An account whose lanes are all disabled still appears.
  assert.equal(homeLimitAccounts([{ providerId: 'antigravity', windows: windows.slice(1) }]).length, 1);
  // The classic layouts keep their compact pick, and other providers still drop unmeasured rows.
  assert.deepEqual(homeLimitAccounts([{ providerId: 'antigravity', windows }], 3, { compact: true })[0].windows.map((window) => window.label), ['Gemini 5-hour']);
  assert.deepEqual(homeLimitAccounts([{ providerId: 'codex', windows }])[0].windows.map((window) => window.label), ['Gemini 5-hour']);
});
