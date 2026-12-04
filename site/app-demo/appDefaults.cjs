'use strict';
// Evaluates the App's own defaultSettings() (src/electron/main.js) so the
// embedded renderer starts from exactly the settings a fresh install has.
// main.js is formatted with every top-level statement starting in column 0, so
// it splits into statements without a parser; the function runs with the
// declarations it needs, without starting Electron.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function topLevelStatements(source) {
  const lines = source.split('\n');
  const statements = [];
  let current = null;
  for (const line of lines) {
    const opensStatement = /^[A-Za-z_$]/.test(line) && !/^(else|catch|finally)\b/.test(line);
    if (opensStatement) {
      current = { lines: [line] };
      statements.push(current);
    } else if (current) {
      current.lines.push(line);
    }
  }
  return statements.map(({ lines: body }) => {
    const text = body.join('\n');
    const names = new Set();
    let match = text.match(/^(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/);
    if (match) names.add(match[1]);
    match = text.match(/^(?:const|let|var)\s+([A-Za-z_$][\w$]*)/);
    if (match) names.add(match[1]);
    match = text.match(/^(?:const|let|var)\s+\{([\s\S]*?)\}\s*=/);
    if (match) {
      for (const part of match[1].split(',')) {
        const name = part.split(':').pop().split('=')[0].trim();
        if (/^[A-Za-z_$][\w$]*$/.test(name)) names.add(name);
      }
    }
    return { text, names };
  });
}

function defaultSettings(repoRoot, { platform = 'darwin' } = {}) {
  const file = path.join(repoRoot, 'src/electron/main.js');
  const statements = topLevelStatements(fs.readFileSync(file, 'utf8'));
  // Include only the declarations read by defaultSettings. A new dependency
  // fails the site build until it is explicitly added here.
  const references = new Set([
    'defaultSettings', 'HUB_DEFAULT_PORT', 'parseBoolean', 'normalizeSyncContentState',
    'normalizeLiquidGlassTint', 'fontSettingsApi', 'createDefaultTrayLayout', 'pluginPlacements',
    'defaultDeviceId', 'clientsCsvForSetting', 'defaultViewDisplayPreferences',
    'defaultHomeModulePreferences', 'normalizeHomeModuleCounts', 'normalizeHistoryIntervalMs',
    'normalizeSyncUploadIntervalMs', 'parseLimitProviders', 'defaultLimitProviderOrder',
    'HOME_LIMIT_ACCOUNT_COUNT_DEFAULT', 'normalizeLimitsRefreshMode', 'normalizeLimitsRefreshMs',
    'normalizeCurrency', 'initialAccountSettings'
  ]);
  const code = statements.filter((statement) => [...statement.names].some(name => references.has(name))).map((statement) => statement.text).join('\n')
    + '\nmodule.exports = defaultSettings();';
  const sandbox = {
    module: { exports: {} },
    require: (id) => require(id.startsWith('.') ? path.resolve(path.dirname(file), id) : id),
    process: { platform, arch: 'arm64', env: {}, versions: process.versions, cwd: () => repoRoot },
    __dirname: path.dirname(file),
    __filename: file,
    console: { log() {}, warn() {}, error() {} },
    Buffer, URL, setTimeout, clearTimeout, setInterval, clearInterval
  };
  vm.runInNewContext(code, sandbox, { filename: 'main.js#defaultSettings' });
  return JSON.parse(JSON.stringify(sandbox.module.exports));
}

module.exports = { defaultSettings };
