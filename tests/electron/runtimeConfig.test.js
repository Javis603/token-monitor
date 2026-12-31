'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const {
  USAGE_STRUCTURAL_KEYS,
  classifySettingsChange,
  diagnosticConfigurationFromSettings,
  envelopeFromSettings,
  limitsConfigFromSettings,
  normalizeAllTimeSince,
  normalizeCursorAccountIds,
  usageConfigFingerprint,
  usageConfigFromSettings
} = require('../../src/electron/runtimeConfig');
const { collectionSchedule } = require('../../src/electron/settings/collection.mts');
const { alibabaVariant } = require('../../src/shared/providers/alibaba/limits');
const { clineApiKey } = require('../../src/shared/providers/cline/limits');

const BASE_USAGE_SETTINGS = Object.freeze({
  clients: 'claude',
  customScanPaths: {},
  allTimeSince: '2024-01-01',
  collectionIntervalMs: 5 * 60 * 1000,
  collectionMode: 'smart',
  historyEnabled: true,
  historyIntervalMs: 15 * 60 * 1000,
  sessionUsageArchiveEnabled: true,
  projectsEnabled: true,
  wslScanEnabled: true
});

test('startup Antigravity self-sync deferral is opt-in', () => {
  assert.equal(usageConfigFromSettings({}).deferAntigravityStartupSync, false);
  assert.equal(usageConfigFromSettings({}, { deferAntigravityStartupSync: true }).deferAntigravityStartupSync, true);
});

test('Cursor account metadata ids are trimmed, deduplicated, and bounded', () => {
  assert.deepEqual(
    normalizeCursorAccountIds([' work ', 'work', '', 'personal', 'x'.repeat(257)]),
    ['work', 'personal']
  );
});

test('WSL scanning defaults off and preserves explicit saved choices', () => {
  assert.equal(usageConfigFromSettings({}).wslScanEnabled, false);
  assert.equal(usageConfigFromSettings({ wslScanEnabled: false }).wslScanEnabled, false);
  assert.equal(usageConfigFromSettings({ wslScanEnabled: true }).wslScanEnabled, true);
});

test('the headless agent defaults WSL scanning off and honors env and CLI opt-in', () => {
  const agent = fs.readFileSync(path.resolve(__dirname, '../../src/agent/agent.js'), 'utf8');
  const declaration = agent.match(/^const wslScanEnabled = .+;$/m)?.[0];
  assert.ok(declaration, 'agent entry point must resolve the WSL usage option');
  const { parseArgs } = require('../../src/shared/config');
  const { parseBoolean } = require('../../src/shared/limits/providerHelpers');
  const resolve = (argv, env = {}, preferences = {}) => vm.runInNewContext(`${declaration}\nwslScanEnabled`, {
    args: parseArgs(argv), process: { env }, preferences, parseBoolean
  });
  assert.equal(resolve([]), false);
  assert.equal(resolve([], {}, { wslScan: true }), true);
  assert.equal(resolve([], { TOKEN_MONITOR_WSL_SCAN: '0' }, { wslScan: true }), false);
  assert.equal(resolve([], { TOKEN_MONITOR_WSL_SCAN: '1' }), true);
  assert.equal(resolve(['--wslScan=true'], { TOKEN_MONITOR_WSL_SCAN: '0' }), true);
  assert.equal(resolve(['--wslScan=false'], { TOKEN_MONITOR_WSL_SCAN: '1' }), false);
});

function fingerprintForSettings(settings) {
  return usageConfigFingerprint(usageConfigFromSettings(settings, {
    ...collectionSchedule(settings), historyIntervalMs: settings.historyIntervalMs
  }));
}

test('all-time dates are normalized before entering the usage runtime', () => {
  assert.equal(normalizeAllTimeSince('2026-02-28'), '2026-02-28');
  assert.equal(normalizeAllTimeSince('2026-02-30'), '2024-01-01');
  assert.equal(normalizeAllTimeSince('not-a-date'), '2024-01-01');
});

test('usage config fingerprint tracks only effective structural values', () => {
  const base = {
    clients: 'claude,codex',
    historyEnabled: true,
    hiddenClients: 'codex'
  };
  const context = {
    intervalMs: 10 * 60 * 1000,
    historyIntervalMs: 15 * 60 * 1000,
    watchEnabled: true,
    watchTriggersCollection: false,
    intervalRequiresActivity: true
  };
  const baseConfig = usageConfigFromSettings(base, {
    ...context,
    onError: () => 'first',
    logger: () => 'first'
  });
  const displayConfig = usageConfigFromSettings({ ...base, hiddenClients: 'claude', glassBlur: 80 }, {
    ...context,
    onError: () => 'second',
    logger: () => 'second'
  });
  assert.equal(
    usageConfigFingerprint(baseConfig),
    usageConfigFingerprint(displayConfig),
    'callbacks and display-only settings do not identify collection work'
  );
  assert.notEqual(
    usageConfigFingerprint(usageConfigFromSettings(base, context)),
    usageConfigFingerprint(usageConfigFromSettings({ ...base, clients: 'claude' }, context))
  );
});

test('usage config fingerprint dedupes raw settings with the same effective runtime', () => {
  const smartContext = {
    intervalMs: 10 * 60 * 1000,
    historyIntervalMs: 15 * 60 * 1000,
    watchEnabled: true,
    watchTriggersCollection: false,
    intervalRequiresActivity: true
  };
  const omittedDefaults = usageConfigFromSettings({ collectionIntervalMs: 5 * 60 * 1000 }, smartContext);
  const explicitDefaults = usageConfigFromSettings({
    collectionIntervalMs: 30 * 60 * 1000,
    historyEnabled: true,
    sessionUsageArchiveEnabled: true,
    projectsEnabled: true,
    wslScanEnabled: false
  }, smartContext);

  assert.equal(
    usageConfigFingerprint(omittedDefaults),
    usageConfigFingerprint(explicitDefaults),
    'smart mode ignores raw intervals and explicit defaults'
  );
  assert.notEqual(
    usageConfigFingerprint(explicitDefaults),
    usageConfigFingerprint(usageConfigFromSettings({ historyEnabled: false }, smartContext))
  );
});

test('every usage structural setting maps to an effective fingerprint change', () => {
  const cases = {
    clients: { clients: 'claude,codex' },
    codexDotsEnabled: { codexDotsEnabled: true },
    codexCloudEnabled: { codexCloudEnabled: true },
    customTools: { customTools: [{ id: 'custom-0123456789abcdef0123456789abcdef', name: 'Clidex', source: 'clidex' }] },
    customScanPaths: { customScanPaths: { claude: [path.resolve('tmp', 'claude-sessions')] } },
    allTimeSince: { allTimeSince: '2025-01-01' },
    collectionIntervalMs: {
      previous: { collectionMode: 'interval' },
      next: { collectionMode: 'interval', collectionIntervalMs: 15 * 60 * 1000 }
    },
    collectionMode: { collectionMode: 'live' },
    historyEnabled: { historyEnabled: false },
    historyIntervalMs: { historyIntervalMs: 30 * 60 * 1000 },
    sessionUsageArchiveEnabled: { sessionUsageArchiveEnabled: false },
    projectsEnabled: { projectsEnabled: false },
    wslScanEnabled: { wslScanEnabled: false }
  };

  assert.deepEqual(Object.keys(cases).sort(), [...USAGE_STRUCTURAL_KEYS].sort());
  for (const [key, entry] of Object.entries(cases)) {
    const previous = { ...BASE_USAGE_SETTINGS, ...(entry.previous || {}) };
    const next = { ...previous, ...(entry.next || entry) };
    assert.equal(classifySettingsChange(previous, next).usageStructural, true, key);
    assert.notEqual(fingerprintForSettings(previous), fingerprintForSettings(next), key);
  }
});

test('diagnostic configuration projects effective normalized values without credentials', () => {
  const configuration = diagnosticConfigurationFromSettings({
    allTimeSince: '2026-02-30',
    historyEnabled: false,
    historyIntervalMs: 'invalid',
    projectsEnabled: false,
    wslScanEnabled: false,
    syncUploadIntervalMs: 'invalid',
    limitsRefreshMs: 'invalid',
    claudeWebCookie: 'sessionKey=secret',
    deepseekApiKey: 'deepseek-secret',
    hubHostSecret: 'hub-secret'
  }, {
    usage: { historyIntervalMs: 'invalid' },
    limits: { env: {}, defaultLimitProviders: 'kimi,zai' },
    syncUploadIntervalMs: 20 * 60 * 1000
  });

  assert.deepEqual(configuration, {
    configurationSource: 'effective-normalized',
    allTimeSince: '2024-01-01',
    historyEnabled: false,
    historyIntervalMs: 15 * 60 * 1000,
    projectsEnabled: false,
    wslScanEnabled: false,
    syncUploadIntervalMs: 20 * 60 * 1000,
    limitsRefreshMode: 'fixed',
    limitsRefreshMs: 5 * 60 * 1000,
    networkProxySource: 'system',
    claudeCliFallbackEnabled: true
  });
  assert.equal(JSON.stringify(configuration).includes('secret'), false);
});

test('diagnostic configuration names the proxy source without its URL', () => {
  const context = { limits: { env: { HTTPS_PROXY: 'http://user:env-secret@proxy.example:8080' } } };
  const fromEnv = diagnosticConfigurationFromSettings({ claudeCliFallbackEnabled: false }, context);
  assert.equal(fromEnv.networkProxySource, 'environment');
  assert.equal(fromEnv.claudeCliFallbackEnabled, false);
  const fromSetting = diagnosticConfigurationFromSettings({ proxyUrl: 'http://proxy.example:3128' }, context);
  assert.equal(fromSetting.networkProxySource, 'setting');
  assert.equal(JSON.stringify([fromEnv, fromSetting]).includes('secret'), false);
  assert.equal(JSON.stringify([fromEnv, fromSetting]).includes('proxy.example'), false);
});

test('diagnostic configuration preserves a custom all-time date and false flags', () => {
  const configuration = diagnosticConfigurationFromSettings({
    allTimeSince: '2025-06-01',
    historyEnabled: false,
    historyIntervalMs: 60 * 60 * 1000,
    projectsEnabled: false,
    wslScanEnabled: false,
    syncUploadIntervalMs: 0,
    limitsRefreshMs: 60 * 1000
  }, { limits: { env: {}, defaultLimitProviders: 'kimi' } });

  assert.equal(configuration.allTimeSince, '2025-06-01');
  assert.equal(configuration.historyEnabled, false);
  assert.equal(configuration.projectsEnabled, false);
  assert.equal(configuration.wslScanEnabled, false);
  assert.equal(configuration.historyIntervalMs, 60 * 60 * 1000);
  assert.equal(configuration.syncUploadIntervalMs, 0);
  assert.equal(configuration.limitsRefreshMs, 60 * 1000);
});

test('runtime config keeps usage, limits credentials, and envelope in separate inputs', () => {
  const settings = {
    deviceId: 'device-1',
    clients: 'claude,cursor',
    collectionIntervalMs: 300000,
    limitsRefreshMs: 60000,
    cursorDisabledAccountIds: [' work ', 'work', '', 'personal'],
    cursorManualAccountIds: [' manual ', 'manual', ''],
    claudeWebCookie: 'sessionKey=settings-secret',
    kimiApiKey: 'secret',
    openrouterAccountSlots: [{ id: 'work', values: { openrouterApiKey: 'openrouter-secret' }, enabled: true }],
    thirdPartyProfiles: {
      relay: {
        adapter: 'newapi-account',
        baseUrl: 'https://api.example.com',
        accessToken: 'access-secret',
        userId: '42',
        enabled: true
      }
    },
    zaiApiRegion: 'bigmodel-cn'
  };
  const usage = usageConfigFromSettings(settings, {
    agentVersion: '1.2.3',
    intervalMs: 120000,
    historyIntervalMs: 900000,
    watchEnabled: true
  });
  const limits = limitsConfigFromSettings(settings, { env: {}, defaultLimitProviders: 'kimi,zai' });
  const envelope = envelopeFromSettings(settings, { agentVersion: '1.2.3' });

  assert.equal(usage.intervalMs, 120000);
  assert.equal(Object.hasOwn(usage, 'kimiApiKey'), false);
  assert.equal(limits.claudeWebCookie, 'sessionKey=settings-secret');
  assert.equal(limits.kimiApiKey, 'secret');
  assert.deepEqual(limits.cursorDisabledAccountIds, ['work', 'personal']);
  assert.deepEqual(limits.cursorManualAccountIds, ['manual']);
  assert.equal(limits.openrouterProfiles, undefined);
  assert.equal(limits.openrouterAccountSlots[0].values.openrouterApiKey, 'openrouter-secret');
  assert.deepEqual(limits.thirdPartyProfiles, {
    relay: {
      adapter: 'newapi-account',
      baseUrl: 'https://api.example.com',
      accessToken: 'access-secret',
      userId: '42',
      enabled: true
    }
  });
  assert.equal(Object.hasOwn(limits, 'clients'), false);
  assert.deepEqual(envelope, {
    deviceId: 'device-1',
    agentVersion: '1.2.3',
    agentRuntime: 'electron-widget'
  });
});

// Cline is key-only on a machine that runs neither Cline Desktop nor its CLI: the
// saved key is the whole credential lane, and nothing else populates it. Field
// wiring that keeps a credential out of the limits config therefore drops the key
// on the floor — the provider then reads only CLINE_API_KEY / CLINEPASS_API_KEY or
// the discovered sign-in, and a configured key silently collects nothing.
test('a saved Cline API key reaches the limits config and outranks the environment', () => {
  const saved = limitsConfigFromSettings({ clineApiKey: 'sk-cline-saved' }, { env: {} });
  assert.equal(saved.clineApiKey, 'sk-cline-saved');
  assert.equal(clineApiKey({}, saved), 'sk-cline-saved');

  const fromEnv = limitsConfigFromSettings({}, { env: { CLINE_API_KEY: 'sk-cline-env' } });
  assert.equal(clineApiKey({ CLINE_API_KEY: 'sk-cline-env' }, fromEnv), 'sk-cline-env');
  assert.equal(
    clineApiKey({ CLINE_API_KEY: 'sk-cline-env' }, limitsConfigFromSettings({ clineApiKey: 'sk-cline-saved' }, { env: {} })),
    'sk-cline-saved'
  );
});

test('runtime config scopes Trae credentials and prefers saved settings over env', () => {
  const settings = { traeAccessToken: 'saved-token', traeDeviceId: 'saved-device' };
  const limits = limitsConfigFromSettings(settings, {
    env: {
      TRAE_ACCESS_TOKEN: 'env-token',
      TRAE_DEVICE_ID: 'env-device'
    }
  });
  assert.equal(limits.traeAccessToken, 'saved-token');
  assert.equal(limits.traeDeviceId, 'saved-device');

  const classification = classifySettingsChange(settings, {
    ...settings,
    traeDeviceId: 'next-device'
  });
  assert.deepEqual(classification.limitScopes, [{ provider: 'trae' }]);
});

test('runtime config prefers the saved Zed dashboard Cookie and scopes changes to Zed', () => {
  const settings = { zedCookie: 'zed.session=saved' };
  const limits = limitsConfigFromSettings(settings, {
    env: { TOKEN_MONITOR_ZED_COOKIE: 'zed.session=env' }
  });
  assert.equal(limits.zedCookie, 'zed.session=saved');

  const classification = classifySettingsChange(settings, {
    ...settings,
    zedCookie: 'zed.session=next'
  });
  assert.deepEqual(classification.limitScopes, [{ provider: 'zed' }]);
});

test('limits config resolves managed credentials at dispatch time through context', () => {
  const limits = limitsConfigFromSettings({ codexManagedAccounts: [{ id: 'stale' }] }, {
    env: {},
    codexManagedAccounts: [{ id: 'live', homePath: '/tmp/live' }],
    antigravityManagedAccounts: [{ id: 'antigravity', credentials: { accessToken: 'oauth' } }],
    mimoManagedAccounts: [{ id: 'mimo', cookieHeader: 'allowlisted' }]
  });
  assert.deepEqual(limits.codexManagedAccounts, [{ id: 'live', homePath: '/tmp/live' }]);
  assert.deepEqual(limits.antigravityManagedAccounts, [{ id: 'antigravity', credentials: { accessToken: 'oauth' } }]);
  assert.deepEqual(limits.mimoManagedAccounts, [{ id: 'mimo', cookieHeader: 'allowlisted' }]);
});

test('desktop WorkBuddy Local App monitoring stays inactive outside the selected provider lane', () => {
  const limits = limitsConfigFromSettings({}, { env: {}, workbuddyDesktopSessionOnly: true });
  assert.equal(limits.workbuddyDesktopSessionSupported, true);
  assert.equal(limits.workbuddyDesktopSessionEnabled, false);
  assert.equal(limits.workbuddyAccessToken, '');
  assert.equal(Object.hasOwn(limits, 'workbuddyEndpoint'), false);
});

test('desktop WorkBuddy Local App monitoring preserves an unsupported platform capability', () => {
  const limits = limitsConfigFromSettings({}, {
    env: {},
    workbuddyDesktopSessionOnly: true,
    workbuddyDesktopSessionSupported: false,
    workbuddyDesktopSessionEnabled: false
  });
  assert.equal(limits.workbuddyDesktopSessionSupported, false);
  assert.equal(limits.workbuddyDesktopSessionEnabled, false);
  assert.equal(limits.workbuddyAccessToken, '');
});

test('desktop WorkBuddy Local App monitoring resolves session metadata when its provider lane is enabled', () => {
  const limits = limitsConfigFromSettings({}, {
    env: {},
    workbuddyDesktopSessionOnly: true,
    workbuddyDesktopSessionEnabled: true,
    workbuddyLocalSession: {
      userId: 'local-user',
      enterpriseId: 'local-enterprise',
      accountType: 'enterprise'
    }
  });
  assert.equal(limits.workbuddyDesktopSessionEnabled, true);
  assert.equal(limits.workbuddyUserId, 'local-user');
  assert.equal(limits.workbuddyEnterpriseId, 'local-enterprise');
  assert.equal(limits.workbuddyAccountType, 'enterprise');
  assert.equal(limits.workbuddyAccessToken, '');
});

test('desktop WorkBuddy Local App monitoring carries the session read reason', () => {
  const sealed = limitsConfigFromSettings({}, {
    env: {},
    workbuddyDesktopSessionOnly: true,
    workbuddyDesktopSessionEnabled: true,
    workbuddyLocalSession: { authenticated: false, reason: 'encrypted' }
  });
  assert.equal(sealed.workbuddyLocalSessionReason, 'encrypted');

  const readable = limitsConfigFromSettings({}, {
    env: {},
    workbuddyDesktopSessionOnly: true,
    workbuddyDesktopSessionEnabled: true,
    workbuddyLocalSession: { userId: 'local-user', accountType: 'personal' }
  });
  assert.equal(readable.workbuddyLocalSessionReason, '');

  const inactive = limitsConfigFromSettings({}, { env: {}, workbuddyDesktopSessionOnly: true });
  assert.equal(inactive.workbuddyLocalSessionReason, '');
});

test('desktop WorkBuddy auth reads can be disabled without enabling fallback credentials', () => {
  const limits = limitsConfigFromSettings({
    workbuddyAccessToken: 'legacy-settings-token',
    workbuddyUserId: 'legacy-user'
  }, {
    env: {
      TOKEN_MONITOR_WORKBUDDY_ACCESS_TOKEN: 'env-token',
      TOKEN_MONITOR_WORKBUDDY_USER_ID: 'env-user'
    },
    workbuddyDesktopSessionOnly: true,
    workbuddyDesktopSessionEnabled: false,
    workbuddyLocalSession: { userId: 'local-user', accountType: 'personal' }
  });
  assert.equal(limits.workbuddyDesktopSessionEnabled, false);
  assert.equal(limits.workbuddyAccessToken, '');
  assert.equal(limits.workbuddyUserId, '');
  assert.equal(limits.workbuddyAccountType, '');
});

test('desktop WorkBuddy config ignores legacy settings and environment credentials', () => {
  const limits = limitsConfigFromSettings({
    workbuddyAccessToken: 'legacy-settings-token',
    workbuddyUserId: 'legacy-user',
  }, {
    env: {
      TOKEN_MONITOR_WORKBUDDY_ACCESS_TOKEN: 'env-token',
      TOKEN_MONITOR_WORKBUDDY_USER_ID: 'env-user'
    },
    workbuddyDesktopSessionOnly: true,
    workbuddyDesktopSessionEnabled: false
  });
  assert.equal(limits.workbuddyAccessToken, '');
  assert.equal(limits.workbuddyUserId, '');
  assert.equal(limits.workbuddyDesktopSessionEnabled, false);
});

test('settings classifier separates structural, limits reconfigure, sink, and provider invalidation changes', () => {
  const previous = {
    hubMode: 'local',
    clients: 'claude',
    limitsRefreshMs: 300000,
    syncUploadIntervalMs: 0,
    kimiApiKey: 'old'
  };
  const next = {
    ...previous,
    clients: 'claude,cursor',
    limitsRefreshMs: 60000,
    syncUploadIntervalMs: 600000,
    kimiApiKey: 'new'
  };
  const classification = classifySettingsChange(previous, next);
  assert.equal(classification.modeStructural, false);
  assert.equal(classification.usageStructural, true);
  assert.equal(classification.limitsReconfigure, true);
  assert.equal(classification.sinkStructural, true);
  assert.deepEqual(classification.limitScopes, [{ provider: 'kimi' }]);
});

test('display-only settings do not restart producers or probe providers', () => {
  const classification = classifySettingsChange(
    { currency: 'USD', theme: 'dark' },
    { currency: 'HKD', theme: 'light' }
  );
  assert.equal(classification.modeStructural, false);
  assert.equal(classification.usageStructural, false);
  assert.equal(classification.limitsReconfigure, false);
  assert.equal(classification.sinkStructural, false);
  assert.deepEqual(classification.limitScopes, []);
});

test('Dots visibility changes projection without replacing the observer runtime', () => {
  const previous = { codexDotsEnabled: true, codexDotsVisible: true };
  const next = { ...previous, codexDotsVisible: false };
  assert.equal(classifySettingsChange(previous, next).usageStructural, false);
  assert.equal(usageConfigFingerprint(usageConfigFromSettings(previous)),
    usageConfigFingerprint(usageConfigFromSettings(next)));
  assert.equal(usageConfigFromSettings(next).codexDotsVisible, false);
});

test('OpenRouter slot changes invalidate only the OpenRouter limits lane', () => {
  const classification = classifySettingsChange(
    { openrouterAccountSlots: [{ id: 'work', values: { openrouterApiKey: 'old' }, enabled: true }] },
    { openrouterAccountSlots: [{ id: 'work', values: { openrouterApiKey: 'new' }, enabled: true }] }
  );
  assert.deepEqual(classification.limitScopes, [{ provider: 'openrouter' }]);
});

test('Cursor account selection reconfigures limits and invalidates only the Cursor lane', () => {
  const classification = classifySettingsChange(
    { cursorDisabledAccountIds: [] },
    { cursorDisabledAccountIds: ['account-1'] }
  );
  assert.equal(classification.limitsReconfigure, true);
  assert.deepEqual(classification.limitScopes, [{ provider: 'cursor' }]);
});

test('Cursor ownership metadata distinguishes desktop discovery from headless saved accounts', () => {
  assert.equal(limitsConfigFromSettings({}, { env: {} }).cursorManualAccountIds, undefined);
  assert.deepEqual(limitsConfigFromSettings({ cursorManualAccountIds: [] }, { env: {} }).cursorManualAccountIds, []);
  assert.equal(classifySettingsChange(
    { cursorManualAccountIds: [] }, { cursorManualAccountIds: ['user_MANUAL'] }
  ).limitsReconfigure, true);
});

test('WorkBuddy provider selection reconfigures the limits runtime', () => {
  const classification = classifySettingsChange(
    { limitProviders: 'claude' },
    { limitProviders: 'claude,workbuddy' }
  );
  assert.equal(classification.limitsReconfigure, true);
  assert.deepEqual(classification.limitScopes, []);
});

test('Claude Web cookie falls back to env and invalidates only the Claude limits lane', () => {
  const limits = limitsConfigFromSettings({}, {
    env: { CLAUDE_WEB_COOKIE: 'sessionKey=env-secret' }
  });
  assert.equal(limits.claudeWebCookie, 'sessionKey=env-secret');

  const classification = classifySettingsChange(
    { claudeWebCookie: '' },
    { claudeWebCookie: 'sessionKey=settings-secret' }
  );
  assert.deepEqual(classification.limitScopes, [{ provider: 'claude' }]);
  assert.equal(classification.limitsReconfigure, false);
});

test('OpenCode local limits are explicit and invalidate the OpenCode lane', () => {
  assert.equal(limitsConfigFromSettings({}, { env: {} }).opencodeLocalLimitsEnabled, false);
  const limits = limitsConfigFromSettings({ opencodeLocalLimitsEnabled: false }, { env: {} });
  assert.equal(limits.opencodeLocalLimitsEnabled, false);

  const classification = classifySettingsChange(
    { opencodeLocalLimitsEnabled: false },
    { opencodeLocalLimitsEnabled: true }
  );
  assert.equal(classification.limitsReconfigure, true);
  assert.deepEqual(classification.limitScopes, [{ provider: 'opencode' }]);
});

// The widget and the headless agent are two entry points onto one collector, so
// a setting that only one of them resolves is a documented switch that silently
// does nothing on the other. That is what happened to the auto-detected OpenCode
// account: `.env.example` offered the opt-out, the widget honoured it, and the
// agent passed nothing, so an unattended machine kept reporting the account.
test('every OpenCode limits switch the widget honours reaches the headless agent', () => {
  const root = path.resolve(__dirname, '../..');
  const agent = fs.readFileSync(path.join(root, 'src/agent/agent.js'), 'utf8');
  const start = agent.indexOf('const limitsOptions = {');
  assert.ok(start >= 0, 'agent.js should build a limitsOptions object');
  const limitsOptions = agent.slice(start, agent.indexOf('\n};', start));

  // Saved GUI accounts, which the agent has no equivalent of: its credentials
  // come from the environment, and `opencodeCookie` is how they arrive.
  const guiOnly = new Set(['opencodeProfiles']);
  const keys = Object.keys(limitsConfigFromSettings({}, { env: {} }))
    .filter((key) => key.startsWith('opencode') && !guiOnly.has(key));
  assert.ok(keys.length >= 3, 'expected the OpenCode limits options to be discoverable');
  for (const key of keys) {
    assert.match(limitsOptions, new RegExp(`\\b${key}\\b`), `${key} never reaches the agent`);
  }

  // Resolved from the variable `.env.example` documents, with the same default
  // as the widget: on, because the key needs no configuration.
  assert.match(agent, /process\.env\.TOKEN_MONITOR_OPENCODE_AMBIENT/);
  const envExample = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
  assert.match(envExample, /^TOKEN_MONITOR_OPENCODE_AMBIENT=/m);
  assert.equal(limitsConfigFromSettings({}, { env: {} }).opencodeAmbientEnabled, true);
});

test('third-party profile changes invalidate only the third-party limits lane', () => {
  const classification = classifySettingsChange(
    {
      thirdPartyProfiles: {
        work: { adapter: 'newapi-token', baseUrl: 'https://old.example', apiKey: 'old', enabled: true }
      }
    },
    {
      thirdPartyProfiles: {
        work: { adapter: 'newapi-token', baseUrl: 'https://new.example', apiKey: 'new', enabled: true }
      }
    }
  );
  assert.deepEqual(classification.limitScopes, [{ provider: 'thirdparty' }]);
});

// The desktop default for this setting is deliberately empty. A concrete default
// would be merged into settings before any read and would then satisfy the
// provider's `options || env` fallback, making ALIBABA_TOKEN_PLAN_VARIANT dead in
// both the settings UI and the collector.
test('an unset Alibaba variant leaves the env var reachable by the collector', () => {
  const fromEnv = limitsConfigFromSettings(
    { alibabaCookie: 'login_aliyunid_pk=abc', alibabaVariant: '' },
    { env: { ALIBABA_TOKEN_PLAN_VARIANT: 'intl-personal' } }
  );
  assert.equal(fromEnv.alibabaVariant, '');
  assert.equal(alibabaVariant(fromEnv, { ALIBABA_TOKEN_PLAN_VARIANT: 'intl-personal' }), 'intl-personal');

  // An explicit choice still wins over the environment.
  const explicit = limitsConfigFromSettings(
    { alibabaCookie: 'login_aliyunid_pk=abc', alibabaVariant: 'cn' },
    { env: { ALIBABA_TOKEN_PLAN_VARIANT: 'intl-personal' } }
  );
  assert.equal(alibabaVariant(explicit, { ALIBABA_TOKEN_PLAN_VARIANT: 'intl-personal' }), 'cn');

  // With neither, the provider falls back to mainland Team.
  assert.equal(alibabaVariant(limitsConfigFromSettings({}, { env: {} }), {}), 'cn');
});

test('WorkBuddy managed metadata overrides settings while desktop sessions ignore blank/legacy env credentials', () => {
  const managed = [{ id: 'managed', realm: 'cn', userId: 'user', accountKey: 'stable-key' }];
  const sessions = [{ realm: 'ai', authenticated: true, userId: 'ai-user', domain: 'www.workbuddy.ai' }];
  const config = limitsConfigFromSettings({ workbuddyManagedAccounts: [{ id: 'stale' }], workbuddyAccessToken: 'legacy' }, {
    env: { WORKBUDDY_ACCESS_TOKEN: 'env-token', WORKBUDDY_USER_ID: '' },
    workbuddyDesktopSessionOnly: true, workbuddyDesktopSessionEnabled: true,
    workbuddyManagedAccounts: managed, workbuddyLocalSessions: sessions, workbuddyLocalSession: sessions[0]
  });
  assert.deepEqual(config.workbuddyManagedAccounts, managed);
  assert.deepEqual(config.workbuddyLocalSessions, sessions);
  assert.equal(config.workbuddyAccessToken, '');
  assert.equal(config.workbuddyUserId, 'ai-user');
  assert.equal(config.workbuddyRealm, 'ai');
  assert.deepEqual(limitsConfigFromSettings({}, { env: {}, workbuddyManagedAccounts: [] }).workbuddyManagedAccounts, []);
  const headless = limitsConfigFromSettings({}, { env: { WORKBUDDY_ACCESS_TOKEN: 'headless-token' },
    workbuddyLocalSessions: sessions });
  assert.equal(headless.workbuddyAccessToken, 'headless-token');
  assert.equal(headless.workbuddyRealm, 'cn');
  assert.equal(headless.workbuddyLocalSessions, undefined);
});

test('WorkBuddy managed field is private and owned by the managed service', () => {
  const { normalizeAccountPatch, initialAccountSettings, rendererOmittedAccountKeys } = require('../../src/electron/limits/accountSettings');
  const { limitAccountField } = require('../../src/shared/limits/accounts');
  const field = limitAccountField('workbuddy', 'workbuddyManagedAccounts');
  assert.equal(field.kind, 'managed');
  assert.equal(field.contextOverride, true);
  assert.equal(field.persist, 'never');
  assert.equal(field.watch, false);
  assert.equal(field.rendererOmit, true);
  assert.deepEqual(initialAccountSettings({}).workbuddyManagedAccounts, []);
  const patch = { workbuddyManagedAccounts: [{ accessToken: 'untrusted' }] };
  const normalized = { ...patch };
  normalizeAccountPatch(patch, normalized);
  assert.equal(Object.hasOwn(normalized, 'workbuddyManagedAccounts'), false);
  assert.ok(rendererOmittedAccountKeys().includes('workbuddyManagedAccounts'));
  assert.equal(require('../../src/electron/runtimeConfig').LIMIT_PROVIDER_SETTING_KEYS.workbuddy.includes('workbuddyManagedAccounts'), false);
});


test('Claude CLI fallback defaults on and toggling it reconfigures only Claude limits', () => {
  assert.equal(limitsConfigFromSettings({}).claudeCliFallbackEnabled, true);
  for (const enabled of [false, true]) {
    const settings = { claudeCliFallbackEnabled: enabled };
    assert.equal(limitsConfigFromSettings(settings).claudeCliFallbackEnabled, enabled);
    const change = classifySettingsChange({ claudeCliFallbackEnabled: !enabled }, settings);
    assert.equal(change.limitsReconfigure, true);
    assert.deepEqual(change.limitScopes, [{ provider: 'claude', preserveReadings: true }]);
    assert.equal(change.usageStructural, false);
    assert.equal(change.modeStructural, false);
  }
});

test('Antigravity source selection defaults to CLI and refreshes only Antigravity limits', () => {
  const { antigravityReadsCli, normalizeAntigravityQuotaSource } = require('../../src/shared/providers/antigravity/quotaSource');
  for (const unset of [undefined, null, 'invalid', 'cli']) {
    assert.equal(normalizeAntigravityQuotaSource(unset), 'cli');
  }
  assert.equal(normalizeAntigravityQuotaSource('auto'), 'auto');
  assert.equal(normalizeAntigravityQuotaSource('oauth'), 'oauth');
  assert.equal(limitsConfigFromSettings({}).antigravityQuotaSource, 'cli');
  const linked = [{ enabled: false }, { enabled: true }];
  assert.deepEqual(['cli', 'auto', 'oauth'].map(mode => [antigravityReadsCli(mode, linked), antigravityReadsCli(mode, linked.slice(0, 1))]),
    [[true, true], [false, true], [false, false]]);
  for (const mode of ['auto', 'cli', 'oauth']) {
    const settings = { antigravityQuotaSource: mode };
    assert.equal(limitsConfigFromSettings(settings).antigravityQuotaSource, mode);
    const change = classifySettingsChange({ antigravityQuotaSource: mode === 'cli' ? 'auto' : 'cli' }, settings);
    assert.equal(change.limitsReconfigure, true);
    assert.deepEqual(change.limitScopes, [{ provider: 'antigravity', preserveReadings: true }]);
    assert.equal(change.usageStructural, false);
    assert.equal(change.modeStructural, false);
  }
});
