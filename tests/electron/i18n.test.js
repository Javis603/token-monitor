'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  applyTranslations,
  LANGUAGE_OPTIONS,
  MESSAGES,
  normalizeLanguage,
  resolveLocale,
  resolveRegionalLocale,
  translate
} = require('../../src/electron/renderer/i18n');

function fakeElement(dataset = {}) {
  const attributes = {};
  return {
    dataset,
    textContent: '',
    title: '',
    placeholder: '',
    attributes,
    setAttribute(name, value) {
      attributes[name] = value;
    },
    getAttribute(name) {
      return attributes[name];
    }
  };
}

test('normalizeLanguage keeps supported choices and falls back to auto', () => {
  assert.equal(normalizeLanguage('zh-tw'), 'zh-TW');
  assert.equal(normalizeLanguage('zh_cn'), 'zh-CN');
  assert.equal(normalizeLanguage('en'), 'en');
  assert.equal(normalizeLanguage('fr'), 'auto');
  assert.equal(normalizeLanguage(''), 'auto');
});

test('Spanish regional variants resolve to the shared Spanish dictionary', () => {
  for (const tag of ['es', 'es-ES', 'es-MX', 'es-AR', 'es-419', 'ES_es']) {
    assert.equal(normalizeLanguage(tag), 'es', tag);
    assert.equal(resolveLocale('auto', [tag, 'en-US']), 'es', tag);
    assert.equal(resolveLocale(tag, ['en-US']), 'es', tag);
  }
  assert.equal(resolveLocale('auto', ['fr-FR', 'es-ES']), 'es');
  assert.equal(resolveLocale('en', ['es-ES']), 'en');
  assert.equal(resolveRegionalLocale(['es-MX', 'es-ES']), 'es-MX');
  assert.equal(resolveRegionalLocale(['es_ES']), 'es-ES');
});

test('main-process language settings preserve Spanish and its regional variants', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const main = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
  const start = main.indexOf('function normalizeLanguageSetting(');
  const end = main.indexOf('\nfunction normalizeHubPort(', start);
  assert.ok(start >= 0 && end > start);
  const context = { LANGUAGE_VALUES: new Set(LANGUAGE_OPTIONS.map(option => option.value)) };
  vm.runInNewContext(main.slice(start, end), context);
  for (const tag of ['es', 'es-ES', 'es-MX', 'es-419', 'ES_es']) {
    assert.equal(context.normalizeLanguageSetting(tag), 'es', tag);
  }
  assert.equal(context.normalizeLanguageSetting('unsupported', 'es'), 'es');
});

test('Spanish has exact English key and interpolation-placeholder parity', () => {
  assert.deepEqual(Object.keys(MESSAGES.es).sort(), Object.keys(MESSAGES.en).sort());
  const placeholders = value => [...value.matchAll(/\{([a-zA-Z0-9_]+)\}/g)]
    .map(match => match[1]).sort();
  for (const [key, source] of Object.entries(MESSAGES.en)) {
    assert.ok(MESSAGES.es[key].trim(), `${key} must not be empty`);
    assert.deepEqual(placeholders(MESSAGES.es[key]), placeholders(source), key);
  }
});

test('Spanish is selectable and updates text, accessible names and placeholders', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const html = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/index.html'), 'utf8');
  assert.ok(LANGUAGE_OPTIONS.some(option => option.value === 'es' && option.labelKey === 'settings.language.spanish'));
  assert.match(html, /<option value="es" data-i18n="settings\.language\.spanish">Español<\/option>/);
  for (const locale of Object.keys(MESSAGES)) {
    assert.equal(MESSAGES[locale]['settings.language.spanish'], 'Español', locale);
  }
  const label = fakeElement({ i18n: 'settings.common.save' });
  const accessible = fakeElement({ i18nAriaLabel: 'refreshButton.label' });
  const input = fakeElement({ i18nPlaceholder: 'settings.sync.secretPlaceholder' });
  const attributes = {};
  const root = {
    documentElement: { setAttribute: (name, value) => { attributes[name] = value; } },
    querySelectorAll: selector => ({
      '[data-i18n]': [label],
      '[data-i18n-aria-label]': [accessible],
      '[data-i18n-placeholder]': [input]
    })[selector] || []
  };
  assert.equal(applyTranslations(root, 'es-ES'), 'es');
  assert.equal(attributes.lang, 'es');
  assert.equal(label.textContent, 'Guardar');
  assert.equal(accessible.attributes['aria-label'], 'Actualizar estadísticas');
  assert.equal(input.placeholder, 'Secreto compartido opcional');
  assert.equal(translate('es', 'settings.sync.portInUse', { port: 17321 }), 'El puerto 17321 ya está en uso');
  assert.equal(translate('es', 'sessions.backToWithTitle', { title: 'Proyecto', destination: 'Inicio' }), 'Proyecto — Volver a Inicio');
});

test('Language choices use endonyms in every locale', () => {
  const endonyms = {
    en: 'English',
    'zh-TW': '繁體中文',
    'zh-CN': '简体中文',
    ko: '한국어',
    ja: '日本語',
    'pt-BR': 'Português (Brasil)',
    es: 'Español'
  };
  for (const option of LANGUAGE_OPTIONS.filter((entry) => entry.value !== 'auto')) {
    for (const locale of Object.keys(MESSAGES)) {
      assert.equal(MESSAGES[locale][option.labelKey], endonyms[option.value], `${locale} ${option.value}`);
    }
  }
});

test('WSL scan guidance names the core periods, daily history and Recap in every locale', () => {
  const dailyHistory = {
    en: 'daily history', 'zh-TW': '每日歷史', 'zh-CN': '每日历史', ko: '일별 기록',
    ja: '日別履歴', es: 'historial diario', 'pt-BR': 'histórico diário'
  };
  for (const [locale, messages] of Object.entries(MESSAGES)) {
    const description = messages['settings.collection.wslScanDesc'];
    for (const key of ['dashboard.period.today', 'dashboard.period.month', 'dashboard.period.allTime', 'dashboard.tab.recap']) {
      assert.ok(description.includes(messages[key]), `${locale} ${key}`);
    }
    assert.ok(description.includes(dailyHistory[locale]), locale);
  }
});

test('WSL SQLite recovery guidance is localized without English fallback', () => {
  for (const locale of LANGUAGE_OPTIONS.map((option) => option.value).filter((value) => value !== 'auto')) {
    assert.ok(MESSAGES[locale]['settings.collection.wslPanel.sqliteHelp'], locale);
    assert.ok(MESSAGES[locale]['settings.collection.wslPanel.setupGuide'], locale);
  }
});

test('WSL SQLite recovery guidance names Antigravity in every locale', () => {
  for (const locale of LANGUAGE_OPTIONS.map((option) => option.value).filter((value) => value !== 'auto')) {
    assert.match(MESSAGES[locale]['settings.collection.wslPanel.sqliteHelp'], /Antigravity/, locale);
  }
});

test('Unlimited remains a provider quota value token in every locale', () => {
  for (const locale of LANGUAGE_OPTIONS.map((option) => option.value).filter((value) => value !== 'auto')) {
    assert.equal(MESSAGES[locale]['settings.thirdparty.unlimited'], 'Unlimited', locale);
  }
});

test('Sub2API browser-session steps and optional renewal exist in every locale', () => {
  for (const locale of LANGUAGE_OPTIONS.map((option) => option.value).filter((value) => value !== 'auto')) {
    const guidance = [
      MESSAGES[locale]['settings.thirdparty.hintSub2Api'],
      MESSAGES[locale]['settings.thirdparty.sub2ApiStep1'],
      MESSAGES[locale]['settings.thirdparty.sub2ApiStep2'],
      MESSAGES[locale]['settings.thirdparty.sub2ApiStep3'],
      MESSAGES[locale]['settings.thirdparty.sub2ApiStep4'],
      MESSAGES[locale]['settings.thirdparty.sub2ApiCredentialRejected'],
      MESSAGES[locale]['settings.thirdparty.missingSub2ApiToken'],
      MESSAGES[locale]['settings.thirdparty.sub2ApiAccessTokenPlaceholder'],
      MESSAGES[locale]['settings.thirdparty.sub2ApiRefreshTokenPlaceholder']
    ].join('\n');
    assert.match(guidance, /auth_token/, locale);
    assert.match(guidance, /refresh_token/, locale);
  }
  assert.match(MESSAGES.en['settings.thirdparty.sub2ApiStep2'], /Application → Local storage/);
  assert.match(MESSAGES.en['settings.thirdparty.sub2ApiStep4'], /dedicated dashboard session/);
});

test('New API compatibility stays in the preset but not saved-account cards', () => {
  assert.equal(MESSAGES.en['settings.thirdparty.presetNewApi'], 'New API-compatible');
  assert.equal(MESSAGES.en['settings.thirdparty.detailNewApiAccount'], 'New API · Account');
  assert.equal(MESSAGES['zh-TW']['settings.thirdparty.presetNewApi'], 'New API 相容');
  assert.equal(MESSAGES['zh-TW']['settings.thirdparty.detailNewApiAccount'], 'New API · 帳戶');
});

test('resolveLocale maps auto to Chinese variants from browser languages', () => {
  assert.equal(resolveLocale('auto', ['zh-HK', 'en-US']), 'zh-TW');
  assert.equal(resolveLocale('auto', ['zh-Hans-CN', 'en-US']), 'zh-CN');
  assert.equal(resolveLocale('auto', ['en-US']), 'en');
  assert.equal(resolveLocale('zh-CN', ['zh-TW']), 'zh-CN');
});

test('regional locale preserves the OS region for calendar rules', () => {
  assert.equal(resolveRegionalLocale(['en-GB', 'en-US']), 'en-GB');
  assert.equal(resolveRegionalLocale(['en_AU']), 'en-AU');
  assert.equal(resolveRegionalLocale(['invalid locale', 'en-NZ']), 'en-NZ');
  assert.equal(resolveRegionalLocale(['auto', '']), 'en');
});

test('translate falls back to English and interpolates values', () => {
  assert.equal(translate('zh-TW', 'settings.sync.title'), '多裝置同步');
  assert.equal(translate('zh-TW', 'settings.codex.personalWorkspace'), '個人');
  assert.equal(translate('zh-CN', 'settings.codex.personalWorkspace'), '个人');
  assert.equal(translate('zh-CN', 'settings.appUpdate.latestWithStatus', { version: '0.2.1', status: '已是最新' }), 'v0.2.1（已是最新）');
  const diagnosticsDescription = translate('zh-CN', 'settings.about.diagnostics.description');
  assert.equal(typeof diagnosticsDescription, 'string');
  assert.ok(diagnosticsDescription.trim());
  assert.notEqual(diagnosticsDescription, 'settings.about.diagnostics.description');
  assert.equal(translate('zh-TW', 'missing.key'), 'missing.key');
});

test('automatic app update copy describes background downloads, not update checks', () => {
  assert.equal(translate('en', 'settings.appUpdate.automatic'), 'Download updates automatically');
  assert.equal(
    translate('en', 'settings.appUpdate.automaticDescription'),
    "Download new versions in the background. You'll be prompted to restart when ready."
  );
  assert.equal(translate('zh-TW', 'settings.appUpdate.automatic'), '自動下載更新');
  assert.equal(
    translate('zh-TW', 'settings.appUpdate.automaticUnsupportedWindowsPortable'),
    'Portable 版本不支援自動下載，請透過「查看 release」手動更新。'
  );
});

test('Hub deployment copy describes the whole build instead of only its shared core', () => {
  assert.equal(translate('en', 'settings.sync.hubBuild.current', { target: 'Worker' }), 'Worker is up to date');
  assert.equal(
    translate('en', 'settings.sync.hubBuild.updateAvailable', { target: 'Worker' }),
    'Worker update available — redeploy to get the latest Hub build'
  );
  assert.equal(translate('zh-TW', 'settings.sync.hubBuild.current', { target: 'Worker' }), 'Worker 已是最新版本');
  assert.equal(
    translate('zh-TW', 'settings.sync.hubBuild.updateAvailable', { target: 'Worker' }),
    'Worker 有更新可用，重新部署即可取得最新 Hub build'
  );
  assert.equal(
    translate('zh-TW', 'settings.sync.hubBuild.unknown', { target: 'Worker' }),
    'Worker 的部署版本無法識別'
  );
  assert.equal(
    translate('en', 'settings.sync.hubBuild.remoteNewer', { target: 'Worker' }),
    'This Worker was deployed by a newer version of Token Monitor'
  );
  assert.equal(
    translate('zh-TW', 'settings.sync.hubBuild.remoteNewer', { target: 'Worker' }),
    '此 Worker 由較新的 Token Monitor 版本部署'
  );
  for (const locale of Object.keys(MESSAGES)) {
    assert.doesNotMatch(MESSAGES[locale]['settings.sync.hubBuild.current'], /core|核心|코어|コア/i, locale);
    assert.doesNotMatch(MESSAGES[locale]['settings.sync.hubBuild.updateAvailable'], /core|核心|코어|コア/i, locale);
    assert.doesNotMatch(MESSAGES[locale]['settings.sync.hubBuild.unknown'], /custom|自訂|自定义|사용자 지정|カスタム/i, locale);
    assert.doesNotMatch(
      MESSAGES[locale]['settings.sync.hubBuild.remoteNewer'],
      /redeploy|重新部署|재배포|再デプロイ/i,
      locale
    );
    assert.match(MESSAGES[locale]['settings.sync.hubBuild.remoteNewer'], /Token Monitor/, locale);
  }
});

test('tool health copy stays compact and describes snapshots, not liveness', () => {
  assert.equal(
    translate('zh-TW', 'settings.summary.toolsHealth', {
      healthy: 7, review: 5, unavailable: 9
    }),
    '正常 7 · 待查 5 · 未安裝 9'
  );
  assert.equal(translate('zh-TW', 'settings.tools.health.source'), '來源');
  assert.equal(translate('zh-TW', 'settings.tools.health.addCustomSource'), '新增路徑');
  assert.equal(translate('zh-TW', 'settings.tools.health.removeCustomSource'), '移除自訂來源');
  assert.equal(translate('zh-TW', 'settings.tools.health.sync'), '採集');
  assert.equal(translate('zh-TW', 'settings.tools.health.usage'), '用量');
  assert.equal(translate('en', 'settings.tools.health.sync.pending'), 'Sync pending');
  assert.equal(translate('en', 'settings.tools.health.sync.ok'), 'Last sync succeeded');
  assert.equal(translate('zh-TW', 'settings.tools.health.rescanFailed'), '無法重新掃描，請稍後再試。');
});

test('every bundled locale defines every English key', () => {
  const englishKeys = Object.keys(MESSAGES.en).sort();
  for (const locale of Object.keys(MESSAGES).filter((code) => code !== 'en')) {
    const missing = englishKeys.filter((key) => MESSAGES[locale][key] === undefined);
    assert.deepEqual(missing, [], `${locale} should not rely on English fallback`);
  }
});

test('no bundled locale shows the engine\'s upstream name', () => {
  const englishKeys = Object.keys(MESSAGES.en).sort();
  assert.equal(Object.keys(MESSAGES).length, 7);
  for (const [locale, messages] of Object.entries(MESSAGES)) {
    const stale = Object.entries(messages).filter(([key, value]) => /tokscale/i.test(`${key} ${value}`));
    assert.deepEqual(stale, [], locale);
    const extra = Object.keys(messages).filter((key) => !englishKeys.includes(key));
    assert.deepEqual(extra, [], `${locale} should not define keys English lacks`);
    assert.match(messages['settings.tools.health.repairConfirm'], /Antigravity[\s\S]*sync\.lock/, locale);
  }
});

test('every language option has a dictionary, normalizes to itself, and is reachable via auto-detect', () => {
  for (const { value } of LANGUAGE_OPTIONS) {
    assert.equal(normalizeLanguage(value), value, `${value} should normalize to itself`);
    if (value !== 'auto') {
      assert.ok(MESSAGES[value], `${value} should have a message dictionary`);
      assert.equal(resolveLocale('auto', [value]), value, `auto should resolve a ${value} system locale`);
    }
  }
});

test('tray limit labels describe remaining quota instead of ambiguous worst windows', () => {
  assert.equal(translate('zh-TW', 'settings.tray.barsSession'), '額度條：單次剩餘最少');
  assert.equal(translate('zh-TW', 'settings.tray.barsAllSessions'), '額度條：前兩個工具的主要額度');
  assert.equal(translate('zh-CN', 'settings.tray.limitsAllSessions'), '额度：前两个工具的主要额度（12% · 34%）');
  assert.equal(translate('zh-CN', 'settings.tray.barsWindow'), '额度条：任一额度剩余最少');
  assert.equal(translate('ko', 'settings.tray.barsAllSessions'), '한도 바: 처음 두 도구의 주요 한도');
  assert.equal(translate('ko', 'settings.tray.limitsAllSessions'), '한도: 처음 두 도구의 주요 한도 (12% · 34%)');
});

test('live rate tray labels are translated in every bundled locale', () => {
  for (const locale of ['en', 'zh-TW', 'zh-CN', 'ko', 'ja', 'pt-BR']) {
    assert.notEqual(translate(locale, 'settings.tray.liveTokenRate'), 'settings.tray.liveTokenRate');
    assert.notEqual(translate(locale, 'trayMenu.content.liveTokenRate'), 'trayMenu.content.liveTokenRate');
  }
});

test('window shortcut labels stay concise in Chinese', () => {
  assert.equal(translate('zh-TW', 'settings.display.windowShortcut'), '快捷鍵');
  assert.equal(translate('zh-TW', 'settings.shortcut.record'), '錄製');
  assert.equal(translate('zh-TW', 'settings.display.windowShortcutListening'), '按下快捷鍵，Esc 取消。');
  assert.equal(translate('zh-TW', 'settings.display.windowShortcutInvalid', {}, 'darwin'), '請搭配 Cmd、Ctrl 或 Option。');
  assert.equal(translate('zh-TW', 'settings.display.windowShortcutInvalid', {}, 'win32'), '請搭配 Ctrl 或 Alt。');
  assert.equal(translate('zh-TW', 'settings.display.windowShortcutConflict', { shortcut: 'Cmd/Ctrl+Shift+M' }), '無法註冊 Cmd/Ctrl+Shift+M，可能和其他 app 衝突。');
  assert.equal(translate('zh-CN', 'settings.display.windowShortcut'), '快捷键');
  assert.equal(translate('zh-CN', 'settings.shortcut.record'), '录制');
  assert.equal(translate('zh-CN', 'settings.display.windowShortcutListening'), '按下快捷键，Esc 取消。');
  assert.equal(translate('zh-CN', 'settings.display.windowShortcutInvalid', {}, 'darwin'), '请搭配 Cmd、Ctrl 或 Option。');
  assert.equal(translate('zh-CN', 'settings.display.windowShortcutConflict', { shortcut: 'Cmd/Ctrl+Shift+M' }), '无法注册 Cmd/Ctrl+Shift+M，可能和其他 app 冲突。');
});

test('OS-specific copy follows the platform instead of naming every OS at once', () => {
  assert.equal(translate('en', 'settings.display.showTrayIcon', {}, 'darwin'), 'Show menu bar icon');
  assert.equal(translate('en', 'settings.display.showTrayIcon', {}, 'win32'), 'Show tray icon');
  assert.equal(translate('en', 'settings.display.showTrayIcon', {}, 'linux'), 'Show tray icon');
  assert.equal(translate('en', 'settings.display.hideAppIcon', {}, 'darwin'), 'Hide Dock icon');
  assert.equal(translate('en', 'settings.display.hideAppIcon', {}, 'win32'), 'Hide taskbar icon');
  assert.equal(translate('zh-TW', 'settings.displayModes.trayTitle', {}, 'darwin'), '選單列');
  assert.equal(translate('zh-TW', 'settings.displayModes.trayTitle', {}, 'win32'), '系統匣');
  assert.match(translate('en', 'settings.sync.hostNote', {}, 'darwin'), /macOS may prompt/);
  assert.match(translate('en', 'settings.sync.hostNote', {}, 'win32'), /Windows may prompt/);
  assert.doesNotMatch(translate('en', 'settings.sync.hostNote', {}, 'linux'), /prompt/);
  assert.match(translate('en', 'settings.startup.available', {}, 'linux'), /AppImage/);
  assert.doesNotMatch(translate('en', 'settings.startup.available', {}, 'win32'), /Linux|AppImage/);
  assert.match(translate('en', 'settings.limits.connection.manus', {}, 'linux'), /Paste a web session/);
  assert.doesNotMatch(translate('en', 'settings.limits.connection.manus', {}, 'win32'), /Linux/);
  assert.match(translate('en', 'settings.limits.connection.hark', {}, 'win32'), /only read on macOS/);
  assert.doesNotMatch(translate('en', 'settings.limits.connection.hark', {}, 'darwin'), /only/);
});

test('platform variants fall back to the base string, then to English', () => {
  assert.equal(translate('en', 'settings.display.showTrayIcon'), MESSAGES.en['settings.display.showTrayIcon']);
  assert.equal(translate('en', 'settings.display.windowShortcut', {}, 'darwin'), MESSAGES.en['settings.display.windowShortcut']);
  assert.equal(translate('zh-TW', 'settings.startup.available', {}, 'linux'), MESSAGES['zh-TW']['settings.startup.available@linux']);
  const original = MESSAGES.ja['settings.display.showTrayIcon@darwin'];
  delete MESSAGES.ja['settings.display.showTrayIcon@darwin'];
  try {
    assert.equal(translate('ja', 'settings.display.showTrayIcon', {}, 'darwin'), MESSAGES.ja['settings.display.showTrayIcon']);
  } finally {
    MESSAGES.ja['settings.display.showTrayIcon@darwin'] = original;
  }
});

test('platform variants exist in every locale and keep the base placeholders', () => {
  const variantKeys = Object.keys(MESSAGES.en).filter((key) => key.includes('@'));
  assert.ok(variantKeys.length > 0);
  const placeholders = (value) => [...value.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((match) => match[1]).sort();
  for (const key of variantKeys) {
    const base = key.slice(0, key.indexOf('@'));
    assert.ok(['darwin', 'win32', 'linux'].includes(key.slice(key.indexOf('@') + 1)), key);
    for (const locale of Object.keys(MESSAGES)) {
      assert.ok(MESSAGES[locale][key]?.trim(), `${locale} ${key}`);
      assert.deepEqual(placeholders(MESSAGES[locale][key]), placeholders(MESSAGES.en[base]), `${locale} ${key}`);
    }
  }
});

test('DevTools setup steps name the shortcut for the current platform', () => {
  assert.equal(translate('en', 'settings.claude.step2', {}, 'darwin'), 'Open DevTools (Cmd+Opt+I) -> Application/Storage -> Cookies -> https://claude.ai.');
  assert.equal(translate('en', 'settings.claude.step2', {}, 'win32'), 'Open DevTools (F12) -> Application/Storage -> Cookies -> https://claude.ai.');
  assert.equal(translate('ja', 'settings.mimo.step2', {}, 'linux'), 'DevTools（F12）-> Networkを開き、ページを再読み込みします。');
  for (const locale of Object.keys(MESSAGES)) {
    for (const [key, value] of Object.entries(MESSAGES[locale])) {
      assert.doesNotMatch(value, /F12.{0,4}(Cmd|Ctrl)/, `${locale} ${key}`);
    }
  }
});

test('applyTranslations resolves platform variants', () => {
  const el = fakeElement({ i18n: 'settings.display.showTrayIcon' });
  const root = {
    querySelectorAll: (selector) => (selector === '[data-i18n]' ? [el] : []),
    documentElement: { setAttribute() {} }
  };
  applyTranslations(root, 'en', 'darwin');
  assert.equal(el.textContent, 'Show menu bar icon');
  applyTranslations(root, 'en', 'win32');
  assert.equal(el.textContent, 'Show tray icon');
});

test('AI limit capability labels stay compact in Chinese', () => {
  assert.equal(translate('en', 'settings.limits.capability.oauthAppCli'), 'OAuth/App/CLI');
  assert.equal(translate('zh-TW', 'settings.limits.capability.appMustBeOpen'), '需開啟 App 或 CLI');
  assert.equal(translate('zh-TW', 'settings.limits.capability.oauthAppCli'), 'OAuth/App/CLI');
  assert.equal(translate('zh-TW', 'settings.limits.capability.manualLogin'), '手動登入');
  assert.equal(translate('zh-TW', 'settings.limits.status.openApp'), '請開啟 App 或 CLI');
  assert.equal(translate('zh-TW', 'settings.limits.status.linked'), '已連線');
  assert.equal(translate('zh-TW', 'settings.limits.device.local'), '本機');
  assert.equal(translate('zh-TW', 'settings.limits.device.from', { device: 'work-mac' }), '來自 work-mac');
  assert.equal(translate('zh-TW', 'settings.limits.device.localAndSynced', { count: 2 }), '本機 + 2 同步');
  assert.equal(translate('zh-TW', 'settings.limits.device.localAlso'), '本機也有');
  assert.equal(translate('zh-TW', 'settings.limits.capability.web'), 'Web');
  assert.equal(translate('zh-TW', 'settings.limits.capability.webApi'), 'Web/API');
  assert.equal(translate('zh-TW', 'settings.limits.capability.codingPlan'), 'Coding Plan');
  assert.equal(translate('zh-TW', 'settings.kimi.webFallback'), '選用：Kimi Web 備援');
  assert.equal(translate('zh-TW', 'settings.kimi.step3'), '找到 access_token，複製它的 Value。');
  assert.equal(translate('zh-CN', 'settings.limits.capability.appMustBeOpen'), '需打开 App 或 CLI');
  assert.equal(translate('zh-CN', 'settings.limits.capability.oauthAppCli'), 'OAuth/App/CLI');
  assert.equal(translate('zh-CN', 'settings.limits.capability.manualLogin'), '手动登录');
  assert.equal(translate('zh-CN', 'settings.limits.device.from', { device: 'work-mac' }), '来自 work-mac');
  assert.equal(translate('zh-CN', 'settings.limits.status.noSyncedData'), '暂无同步数据');
});

test('Claude prepaid balance copy points to its merged provider panel', () => {
  assert.equal(
    translate('en', 'settings.limits.prepaidBalanceDesc'),
    'Shows your claude.ai credit balance and expiry dates. Sign in to Claude Web here; the balance appears when the account has credits.'
  );
  assert.equal(
    translate('zh-TW', 'settings.limits.prepaidBalanceDesc'),
    '顯示 claude.ai 的信用餘額與到期日。請在此登入 Claude Web；帳號有餘額時才會顯示。'
  );
  assert.equal(
    translate('zh-CN', 'settings.limits.prepaidBalanceDesc'),
    '显示 claude.ai 的信用余额与到期日。请在此登录 Claude Web；账号有余额时才会显示。'
  );
  assert.doesNotMatch(translate('ko', 'settings.limits.prepaidBalanceDesc'), /Claude 계정/);
  assert.doesNotMatch(translate('ja', 'settings.limits.prepaidBalanceDesc'), /Claudeアカウント/);
});

test('applyTranslations updates accessible names without native tooltips', () => {
  const title = fakeElement({ i18n: 'settings.sync.title' });
  const button = fakeElement({ i18nAriaLabel: 'settings.sync.copySecret' });
  const dismiss = fakeElement({ i18nAriaLabel: 'settings.appUpdate.dismiss' });
  const input = fakeElement({ i18nPlaceholder: 'settings.sync.secretPlaceholder' });
  const paste = fakeElement({ i18nAriaLabel: 'settings.sync.pasteSecret' });
  const langOption = fakeElement({ i18n: 'settings.language.zhTW' });
  const documentElement = fakeElement();
  const root = {
    documentElement,
    querySelectorAll(selector) {
      if (selector === '[data-i18n]') return [title, langOption];
      if (selector === '[data-i18n-aria-label]') return [button, dismiss, paste];
      if (selector === '[data-i18n-placeholder]') return [input];
      return [];
    }
  };

  applyTranslations(root, 'zh-TW');

  assert.equal(title.textContent, '多裝置同步');
  assert.equal(button.getAttribute('aria-label'), '複製密鑰');
  assert.equal(button.getAttribute('title'), undefined);
  assert.equal(paste.getAttribute('title'), undefined);
  assert.equal(paste.getAttribute('aria-label'), '貼上密鑰');
  assert.equal(dismiss.getAttribute('aria-label'), '忽略此版本');
  assert.equal(input.placeholder, '選填的共享密鑰');
  assert.equal(langOption.textContent, '繁體中文');
  assert.equal(documentElement.getAttribute('lang'), 'zh-TW');
});

test('service status provider preference labels exist in Chinese', () => {
  assert.equal(translate('zh-TW', 'serviceStatus.providersNote'), '選擇 Status 頁顯示哪些服務、以及順序。');
  assert.equal(translate('zh-TW', 'serviceStatus.allHidden'), '已隱藏所有服務');
});

test('the affected-component count is localized', () => {
  assert.equal(translate('en', 'serviceStatus.components', { count: 4 }), 'Affected: 4');
  assert.equal(translate('zh-TW', 'serviceStatus.components', { count: 4 }), '受影響組件：4');
  assert.equal(translate('zh-CN', 'serviceStatus.components', { count: 4 }), '受影响组件：4');
});

test('relative status timestamps are localized', () => {
  assert.equal(translate('zh-TW', 'serviceStatus.agoSeconds', { n: 5 }), '5 秒前');
  assert.equal(translate('zh-TW', 'serviceStatus.agoMinutes', { n: 3 }), '3 分鐘前');
});

test('status refresh interval labels exist in Chinese', () => {
  assert.equal(translate('zh-TW', 'serviceStatus.refreshEvery'), '檢查間隔');
  assert.equal(translate('zh-TW', 'serviceStatus.refreshManual'), '手動');
  assert.equal(translate('zh-TW', 'serviceStatus.refreshMinutes', { n: 5 }), '5 分鐘');
});

test('view switcher actions are localized', () => {
  assert.equal(translate('en', 'views.switcher.next', { view: 'Models' }), 'Next: Models');
  assert.equal(translate('zh-TW', 'views.switcher.next', { view: '模型' }), '下一個：模型');
  assert.equal(translate('zh-TW', 'views.switcher.choose'), '選擇視圖');
  assert.equal(translate('zh-CN', 'views.switcher.next', { view: '模型' }), '下一个：模型');
  assert.equal(translate('zh-CN', 'views.switcher.choose'), '选择视图');
  assert.equal(translate('en', 'views.backHome'), 'Back to Home');
  assert.equal(translate('zh-TW', 'views.backHome'), '返回主頁');
  assert.equal(translate('zh-CN', 'views.backHome'), '返回主页');
});


test('Notch settings and shared labels are present in every bundled locale', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const html = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/index.html'), 'utf8');
  const notch = html.split('id="notchFeature"')[1].split('id="floatingBubbleOptions"')[0];
  const keys = [...new Set(['settings.notch.title',
    'settings.notch.accountTitle', 'settings.notch.summaryModeNote',
    ...['sessions', 'tray', 'custom'].map(mode => `settings.notch.summaryMode.${mode}Note`),
    ...[...notch.matchAll(/data-i18n="([^"]+)"/g)].map(match => match[1])])];
  assert.ok(keys.includes('settings.notch.iconRings'));
  assert.ok(keys.includes('settings.notch.summaryModeNote'));
  assert.ok(keys.includes('settings.notch.warnColors'));
  assert.ok(keys.includes('settings.appearance.macBackdropVibrancy'));
  for (const locale of LANGUAGE_OPTIONS.map(option => option.value).filter(value => value !== 'auto')) {
    for (const key of keys) {
      assert.ok(MESSAGES[locale][key]?.trim(), `${locale}: ${key} must not rely on fallback`);
      const label = fakeElement({ i18n: key });
      applyTranslations({ querySelectorAll: selector => selector === '[data-i18n]' ? [label] : [] }, locale);
      assert.equal(label.textContent, MESSAGES[locale][key]);
    }
  }
  assert.equal(translate('zh-CN', 'settings.notch.iconRings'), '显示额度与采集状态');
  assert.equal(translate('zh-CN', 'settings.notch.summaryMode.tray'), '与菜单栏相同');
});

test('Spanish subscription cadence pluralizes months and years without changing other locales', () => {
  const { cadenceText } = require('../../src/shared/subscriptionText');
  const es = (key, params) => translate('es', key, params);
  for (const [interval, one, many] of [['month', 'mes', 'meses'], ['year', 'año', 'años']]) {
    assert.equal(cadenceText(es, { interval, intervalCount: 1 }), one);
    assert.equal(cadenceText(es, { interval, intervalCount: 2 }), `2 ${many}`);
    assert.equal(cadenceText(es, { interval, intervalCount: 12 }), `12 ${many}`);
    for (const locale of Object.keys(MESSAGES).filter(locale => locale !== 'es')) {
      const unit = MESSAGES[locale][`settings.subscriptions.unit${interval === 'year' ? 'Year' : 'Month'}`];
      const expected = MESSAGES[locale]['settings.subscriptions.everyN'].replace('{count}', '2').replace('{unit}', unit);
      assert.equal(cadenceText((key, params) => translate(locale, key, params), { interval, intervalCount: 2 }), expected, locale);
    }
  }
  const params = Object.freeze({ count: 2, unit: 'mes' });
  assert.equal(es('settings.subscriptions.everyN', params), '2 meses');
  assert.equal(params.unit, 'mes');
});

test('Spanish quantity labels use count-neutral wording for one and multiple items', () => {
  for (const count of [0, 1, 2]) {
    assert.equal(translate('es', 'subscription.tooltip.months', { months: count }), `Meses: ${count}`);
    assert.equal(translate('es', 'home.activeDays', { count }), `Días activos: ${count}`);
    assert.equal(translate('es', 'home.activeDaysYear', { count }), `Días activos (últimos 12 meses): ${count}`);
    for (const key of Object.keys(MESSAGES.es).filter(key => key.endsWith('.nAccounts'))) {
      assert.equal(translate('es', key, { count }), `Cuentas: ${count}`, key);
    }
  }
});
