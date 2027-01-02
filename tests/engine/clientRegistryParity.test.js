'use strict';

// Read the checked-in registries, never --help, a cached binary or a Rust toolchain.
// A new scan partition, root kind or environment lookup should require a decision
// here even when it isn't part of the default client list.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { CLIENT_IDS, FORK_ONLY_CLIENT_IDS } = require('../../src/shared/clientCatalog');
const { antigravityCliDataDir, clientSourceRoots } = require('../../src/shared/clientSources');
const { clientDiagnosticRoots } = require('../../src/shared/clientSourceObservations');
const { tokscaleClientFilter } = require('../../src/shared/engine/cliAdapter');
const { normalizeClientName } = require('../../src/shared/usage');
const {
  clientWatchCandidates, clientsForWatchPath, watchAttributionRootsForClients, watchIgnoreMatcher
} = require('../../src/shared/watchPolicy');

function rust(file) {
  return fs.readFileSync(path.join(__dirname, '../../engine/crates/tm-core/src', file), 'utf8')
    .split(/#\[cfg\(test\)\]\s*mod tests\b/)[0].replace(/^\s*\/\/.*$/gm, '');
}

const clients = rust('clients.rs');
const scanner = rust('scanner.rs');

// These upstream parsers have no tracked JS source. The last two are the
// fork's separate measured and estimated DeepTutor partitions.
const ENGINE_ONLY_CLIENTS = [
  'aside', 'bb', 'codebuff', 'crush', 'empryo', 'freebuff', 'gjc', 'hindsight', 'kimchi', 'mux', 'roocode',
  // Cloud/import caches without a Token Monitor sync or native watch source.
  'capy', 'devin-cloud', 'factory-cloud', 'trae', 'warp',
  // The upstream Sable parser has no tracked Token Monitor source.
  'sable',
  // Code AF logs and user-written vLLM receipts are engine filters only.
  'codeaf', 'vllm',
  'deeptutor', 'deeptutor-estimated'
];

// Split at each macro entry before extracting fields so a missing field
// cannot silently borrow the next client's value. Ignore display metadata.
function registry() {
  const body = clients.match(/define_clients!\s*\(([\s\S]*?)\n\s*\);/)[1];
  const entries = body.split(/(?=\b\w+\s*=\s*\d+\s*=>\s*\{)/).filter(s => s.trim());
  assert.equal(entries.length, body.match(/=>/g).length, 'unparsed define_clients! entry');
  return entries.map((entry, index) => {
    const [, variant, number] = entry.match(/^(\w+)\s*=\s*(\d+)/);
    assert.equal(Number(number), index, variant);
    const field = name => {
      const match = entry.match(new RegExp('\\b' + name + ':\\s*"([^"]*)"'));
      assert.ok(match, 'unparsed ' + variant + '.' + name);
      return match[1];
    };
    const root = entry.match(/\broot:\s*PathRoot::(\w+)/)[1];
    return {
      variant, id: field('id'), root, relative: field('relative'),
      ...(root === 'EnvVar' && { variable: field('var'), fallback: field('fallback_relative') })
    };
  });
}

const definitions = registry();
const tracked = definitions.filter(({ id }) => !ENGINE_ONLY_CLIENTS.includes(id));

test('every Rust partition has exactly one JS owner or an explicit engine-only exemption', () => {
  // Fork-only clients bypass ClientId. Resolve the actual registered constants,
  // excluding supplements such as mcode which already have a ClientId.
  const owned = rust('token_monitor/mod.rs').match(/const CLIENTS:[^=]+=\s*&\[([\s\S]*?)\];/)[1];
  const groups = [...owned.matchAll(/ids:\s*&\[([^\]]+)\]/g)];
  assert.equal(groups.length, owned.match(/\bClient\s*\{/g).length, 'unparsed fork registration');
  const fork = groups.flatMap(([, refs]) =>
    refs.split(',').map(s => s.trim()).filter(Boolean).map(ref => {
      const [moduleName, name] = ref.split('::');
      return rust('token_monitor/' + moduleName + '.rs').match(new RegExp('const ' + name + ': &str = "([^"]+)"'))[1];
    }));
  assert.deepEqual(fork.filter(id => !ENGINE_ONLY_CLIENTS.includes(id)).sort(), [...FORK_ONLY_CLIENT_IDS].sort());
  const ids = CLIENT_IDS.flatMap(client => {
    // Includes the umbrella-only names devin, mimo and mistral, which must
    // expand to concrete scan IDs and round-trip into the original partition.
    const scanIds = tokscaleClientFilter(client).split(',');
    for (const id of scanIds) assert.equal(normalizeClientName(id), client, id);
    return scanIds;
  });
  const all = [...ids, ...ENGINE_ONLY_CLIENTS];
  assert.equal(new Set(all).size, all.length, 'duplicate scan owner or stale engine-only exemption');
  assert.deepEqual(all.sort(), [...definitions.map(d => d.id), ...fork].sort());

  // ClientId::from_str accepts only registry IDs. The scanner also recognizes
  // this bridge spelling for an engine-only parser. "synthetic" enables all.
  const aliases = [...scanner.matchAll(/s\.eq_ignore_ascii_case\("([^"]+)"\)\s*\{\s*Some\(ClientId::(\w+)\)/g)];
  assert.deepEqual(aliases.map(([, alias, variant]) => [alias, definitions.find(d => d.variant === variant)?.id]),
    [['9router', 'gjc']]);
});

function fixture(t) {
  const homeDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tm-parity-')));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  // The exporter can fall through to the host even with an injected env.
  return {
    homeDir, cwdDir: homeDir, env: { COPILOT_OTEL_FILE_EXPORTER_PATH: '' },
    windowsFolders: { profile: homeDir, roaming: path.join(homeDir, 'AppData/Roaming') }
  };
}

function mkdir(home, dir) {
  assert.ok(dir.startsWith(home + path.sep), dir);
  fs.mkdirSync(dir, { recursive: true });
}

// Some scanner roots are files or subtrees of a deliberately bounded watch.
// Pin the suffix too: moving threads.db inside a parent watch can still break
// the watcher's file predicate. WorkBuddy and Proma watch only usage subtrees.
const parentWatches = {
  opencode: 'storage/message', hermes: 'state.db', zed: 'threads.db', kiro: 'cli',
  'devin-cli': 'sessions.db', goose: 'sessions.db', kilo: 'kilo.db', unsloth: 'studio.db',
  copilot: 'otel', antigravity: 'sessions'
};
const cacheClients = ['cursor', 'antigravity', 'amp'];

function expectedRoot(def, { homeDir: home, env }) {
  let base;
  switch (def.root) {
    case 'Home': base = home; break;
    case 'GeminiHome': base = path.join(env.GEMINI_CLI_HOME || home, '.gemini'); break;
    case 'EnvVar': base = env[def.variable] || path.join(home, def.fallback); break;
    case 'XdgData': base = env.XDG_DATA_HOME || path.join(home, '.local/share'); break;
    case 'AppData':
      base = process.platform === 'win32' ? path.join(home, 'AppData/Roaming')
        : process.platform === 'darwin' ? path.join(home, 'Library/Application Support')
          : env.XDG_CONFIG_HOME || path.join(home, '.config');
      break;
    case 'ReasonixHome':
      base = env.REASONIX_STATE_HOME || env.REASONIX_HOME ||
        path.join(home, process.platform === 'win32' ? 'AppData/Roaming/reasonix' : '.reasonix');
      break;
    case 'Config':
      // scanner.rs replaces mcode's nominal Config root with headless_roots.
      base = def.id === 'mcode' ? path.join(home, '.config/tokscale')
        : env.TOKSCALE_CONFIG_DIR || path.join(home, '.config/tokscale');
      break;
    default: assert.fail('Unhandled PathRoot::' + def.root + ' for ' + def.id);
  }
  return path.join(base, def.relative);
}

for (const relocated of [false, true]) {
  test('Rust registry roots match JS sources and live attribution ' + (relocated ? 'with overrides' : 'by default'), t => {
    const options = fixture(t);
    const { homeDir, env } = options;
    // Avoid resolving the host's native Windows Roaming known folder.
    if (process.platform === 'win32') env.TOKSCALE_CONFIG_DIR = path.join(homeDir, 'config');
    if (relocated) {
      for (const key of [...tracked.map(d => d.variable).filter(Boolean), 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'REASONIX_STATE_HOME', 'GEMINI_CLI_HOME']) {
        env[key] = path.join(homeDir, 'override', key);
      }
    }
    const csv = CLIENT_IDS.join(',');
    const cases = tracked.map(def => {
      const source = expectedRoot(def, options);
      const suffix = parentWatches[def.id];
      let dir = source;
      if (suffix) {
        assert.ok(source.endsWith(path.sep + path.normalize(suffix)), def.id + ': ' + source);
        dir = source.slice(0, -suffix.length - 1);
      }
      if (def.id === 'workbuddy') dir = path.join(source, 'projects');
      if (def.id === 'proma') dir = path.join(source, 'agent-sessions');
      mkdir(homeDir, def.id === 'antigravity' ? source : dir);
      return { id: def.id, client: normalizeClientName(def.id), dir, source };
    });
    const sources = clientSourceRoots(csv, options);
    const candidates = clientWatchCandidates(csv, options);
    assert.deepEqual(Object.keys(candidates).sort(), [...CLIENT_IDS].sort());
    const roots = watchAttributionRootsForClients(csv, null, options);
    const ignores = Object.fromEntries(CLIENT_IDS.map(id => [id, watchIgnoreMatcher(id, options)]));
    for (const { id, client, dir, source } of cases) {
      // The CLI is added separately after Antigravity's self-sync cache is filtered.
      if (id !== 'antigravity-cli') {
        const diagnosticDir = id === 'copilot' ? source : dir;
        assert.ok(sources[client].some(root => root.dir === diagnosticDir && (!root.sourcePath || root.sourcePath === source)),
          id + ' missing source ' + source);
      }
      if (cacheClients.includes(id)) {
        assert.deepEqual(clientsForWatchPath(source, roots), [], id + ' must never watch its own cache');
        continue;
      }
      if (id !== 'antigravity-cli') assert.ok(candidates[client].includes(dir), id + ' missing watch ' + dir);
      const event = ['workbuddy', 'proma'].includes(id) ? dir : source;
      assert.deepEqual(clientsForWatchPath(event, roots, ignores), [client], id + ': ' + event);
    }
  });
}

// Additional scanner lookups, including the two fork modules with relocatable
// stores. Exercise one key at a time so lower-priority alternatives also run.
const overrides = [
  ['CLAUDE_CONFIG_DIR', 'claude', 'transcripts'],
  ['CODEX_HOME', 'codex', 'archived_sessions'],
  ['TOKSCALE_HEADLESS_DIR', 'codex', 'codex'],
  ['TOKSCALE_HEADLESS_DIR', 'mcode', 'mcode'],
  ['PRIME_AGENT_SESSION_DIR', 'prime-agent', ''],
  ['PRIME_AGENT_CODING_AGENT_SESSION_DIR', 'prime-agent', ''],
  ['REASONIX_HOME', 'reasonix', 'stats'],
  ['SENPI_CODING_AGENT_SESSION_DIR', 'senpi', ''],
  ['CLINE_DIR', 'cline', 'data/sessions'],
  ['CLINE_DATA_DIR', 'cline', 'sessions'],
  ['CLINE_SESSION_DATA_DIR', 'cline', ''],
  ['KIMI_CODE_HOME', 'kimi', 'sessions'],
  ['GOOSE_PATH_ROOT', 'goose', 'data/sessions'],
  ['XDG_DATA_HOME', 'amp', 'amp/threads'],
  ['XDG_CONFIG_HOME', 'devin', 'Devin/User/acp-events'],
  ['COPILOT_HOME', 'copilot', 'session-state'],
  ['GROK_HOME', 'grok', 'agent-host/sessions'],
  ['GEMINI_CLI_HOME', 'antigravity', 'antigravity-acp/conversations'],
  ['GEMINI_CLI_HOME', 'gemini', '.gemini/tmp'],
  ['GEMINI_CLI_HOME', 'gemini', 'tmp'],
  ['GEMINI_CLI_HOME', 'antigravity', 'antigravity-ide/conversations'],
  ['T3CODE_HOME', 'antigravity', 'userdata/providers/antigravity/profile/antigravity-acp/conversations'],
  ['ORCA_USER_DATA_PATH', 'antigravity', 'agy-sessions/profile/conversations'],
  ['ORCA_USER_DATA_PATH', 'opencode', 'managed-data-accounts/opencode/profile/data/opencode'],
  ['QODERCN_CONFIG_DIR', 'qodercn', 'projects'],
  ['TOKEN_MONITOR_QODER_CN_PROJECTS_PATH', 'qodercn', ''],
  ['MINIMAX_DATA_DIR', 'mcode', 'v2/sessions'],
  ['MAVIS_DATA_DIR', 'mcode', 'v2/sessions']
];

// Additional Empryo, Crush and GJC lookups live outside the registry.
// In particular, PI_CONFIG_DIR moves GJC sessions, not Pi or Oh My Pi.
const engineOnlyKeys = [
  'EMPRYO_HOME', 'CRUSH_GLOBAL_DATA', 'GJC_CONFIG_DIR', 'PI_CONFIG_DIR',
  ...definitions.filter(d => ENGINE_ONLY_CLIENTS.includes(d.id) && d.variable).map(d => d.variable)
];

test('engine-only overrides leave tracked watch candidates unchanged', t => {
  const options = fixture(t);
  const csv = CLIENT_IDS.join(',');
  const defaults = clientWatchCandidates(csv, options);
  for (const key of engineOnlyKeys) options.env[key] = path.join(options.homeDir, key);
  assert.deepEqual(clientWatchCandidates(csv, options), defaults);
});

test('every environment key in the Rust root resolvers has a parity case or a documented exception', () => {
  // Include indirect lookups (arrays and cfg-selected names), excluding test
  // fixtures, comments and display strings such as "BB".
  const code = clients.replace(/display:\s*"[^"]*"/g, '') + scanner;
  const names = [...code.matchAll(/"([A-Z][A-Z0-9_]+)"/g)].map(m => m[1]);
  const covered = [
    ...tracked.map(d => d.variable).filter(Boolean), 'REASONIX_STATE_HOME',
    ...overrides.map(([key]) => key), 'APPDATA', 'LOCALAPPDATA', 'HOME', 'COPILOT_OTEL_FILE_EXPORTER_PATH',
    ...engineOnlyKeys,
    // Inherited extra directories are scanner input. JS watches the app's
    // explicit customScanPaths, not arbitrary directories inherited from a shell.
    'TOKSCALE_EXTRA_DIRS'
  ];
  const forkKeys = [...(rust('token_monitor/mcode.rs') + rust('token_monitor/qodercn.rs'))
    .matchAll(/"([A-Z][A-Z0-9_]+)"/g)].map(m => m[1]);
  assert.deepEqual(new Set([...names, ...forkKeys]), new Set(covered));
});

for (const [key, client, relative] of overrides) {
  test([key, 'reaches', client, relative].filter(Boolean).join(' '), t => {
    const options = fixture(t);
    const base = path.join(options.homeDir, 'relocated');
    options.env[key] = base;
    const dir = path.join(base, relative);
    mkdir(options.homeDir, dir);
    const roots = watchAttributionRootsForClients(client, null, options);
    assert.deepEqual(clientsForWatchPath(dir, roots), [client], dir);
  });
}

test('Copilot exporter watches its parent but attributes only the configured file', t => {
  const options = fixture(t);
  const dir = path.join(options.homeDir, 'export');
  mkdir(options.homeDir, dir);
  const file = path.join(dir, 'events.jsonl');
  options.env.COPILOT_OTEL_FILE_EXPORTER_PATH = file;
  const roots = watchAttributionRootsForClients('copilot', null, options);
  assert.deepEqual(clientsForWatchPath(file, roots), ['copilot']);
  assert.deepEqual(clientsForWatchPath(path.join(dir, 'other.jsonl'), roots), []);
});

test('OpenClaw scans the legacy agent stores as well as the current store', t => {
  const options = fixture(t);
  const legacy = scanner.match(/for legacy_relative in \[([^\]]+)\]/)[1];
  const dirs = [...legacy.matchAll(/"([^"]+)"/g)].map(m => path.join(options.homeDir, m[1]));
  assert.ok(dirs.length);
  for (const dir of dirs) mkdir(options.homeDir, dir);
  const roots = watchAttributionRootsForClients('openclaw', null, options);
  const ignores = { openclaw: watchIgnoreMatcher('openclaw', options) };
  for (const dir of dirs) {
    for (const file of ['main/sessions/turn.jsonl', 'main/agent/openclaw-agent.sqlite-wal']) {
      assert.deepEqual(clientsForWatchPath(path.join(dir, file), roots, ignores), ['openclaw'], dir);
    }
  }
});

test('Windows home-rooted sources use the supplied profile unless HOME is native and absolute', () => {
  const homeDir = 'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\fixture';
  const USERPROFILE = 'C:\\Users\\runneradmin';
  for (const HOME of [undefined, '/home/runner', 'C:relative', 'D:\\redirect']) {
    const options = { platform: 'win32', homeDir, env: { USERPROFILE, HOME } };
    const home = HOME === 'D:\\redirect' ? HOME : homeDir;
    const candidates = clientWatchCandidates('dsh,cline,cherrystudio', options);
    assert.deepEqual(candidates.dsh, [path.win32.join(home, '.dsh/sessions')]);
    assert.ok(candidates.cline.includes(path.join(home, '.config/Code/User/globalStorage/saoudrizwan.claude-dev/tasks')));
    assert.ok(candidates.cherrystudio.includes(path.join(home, 'AppData/Roaming/CherryStudio/.claude/projects')));
    const roots = clientDiagnosticRoots('antigravity', options).antigravity;
    assert.equal(roots.find(root => root.id === 'antigravity-cli-data').dir,
      path.join(home, '.gemini/antigravity-cli/conversations'));
    assert.ok(roots.some(root => root.id === 'antigravity-ide-source' && root.dir === path.join(homeDir, '.gemini/antigravity')));
  }
});

test('Windows HOME redirects scanner roots while APPDATA and LOCALAPPDATA add native stores', t => {
  const options = fixture(t);
  const { homeDir } = options;
  const env = {
    USERPROFILE: 'C:\\Users\\runneradmin',
    HOME: process.platform === 'win32' ? path.join(homeDir, 'redirect') : 'D:\\redirect',
    APPDATA: path.join(homeDir, 'roaming'), LOCALAPPDATA: path.join(homeDir, 'local')
  };
  const windows = { ...options, platform: 'win32', env };
  const candidates = clientWatchCandidates(CLIENT_IDS.join(','), windows);
  const sources = clientSourceRoots(CLIENT_IDS.join(','), windows);
  for (const def of tracked) {
    if (def.root !== 'Home' && def.root !== 'EnvVar') continue;
    const source = path.win32.join(env.HOME, def.fallback || '', def.relative);
    if (def.id === 'antigravity-cli') {
      assert.equal(path.win32.normalize(antigravityCliDataDir(windows)), source);
      continue;
    }
    const dirs = sources[normalizeClientName(def.id)].map(({ dir }) => path.win32.normalize(dir));
    const suffix = parentWatches[def.id];
    const expected = suffix && def.id !== 'copilot' ? path.win32.dirname(source) : source;
    const child = { workbuddy: 'projects', proma: 'agent-sessions' }[def.id];
    assert.ok(dirs.includes(child ? path.win32.join(expected, child) : expected), def.id + ': ' + source);
  }
  assert.ok(candidates.amp.includes(path.join(env.HOME, '.local/share/amp/threads')));
  assert.ok(candidates.zed.includes(path.join(env.LOCALAPPDATA, 'Zed/threads')));
  assert.ok(candidates.cherrystudio.includes(path.join(env.HOME, 'AppData/Roaming/CherryStudio/.claude/projects')));
  assert.ok(!candidates.cherrystudio.includes(path.join(env.APPDATA, 'CherryStudio/.claude/projects')));
  for (const base of [env.APPDATA, path.join(env.HOME, 'AppData/Roaming')]) {
    assert.ok(candidates.cline.includes(path.join(base, 'Code/User/globalStorage/saoudrizwan.claude-dev/tasks')), base);
  }
  for (const edition of ['catpaw-moon', 'catpaw-overseas']) {
    assert.ok(candidates.catpaw.includes(path.join(env.HOME, 'AppData/Roaming', edition)));
  }
});

test('Hermes scans every default home and its profiles unless HERMES_HOME scopes the scan', t => {
  const options = fixture(t);
  const { homeDir, env } = options;
  options.platform = 'win32';
  env.LOCALAPPDATA = path.join(homeDir, 'local');
  const homes = [path.join(homeDir, '.hermes'), path.join(env.LOCALAPPDATA, 'hermes'), path.join(homeDir, 'AppData/Local/hermes')];
  for (const dir of homes) {
    mkdir(homeDir, path.join(dir, 'profiles/user'));
    fs.writeFileSync(path.join(dir, 'state.db'), '');
    fs.writeFileSync(path.join(dir, 'profiles/user/state.db'), '');
  }
  const roots = watchAttributionRootsForClients('hermes', null, options);
  for (const dir of homes) {
    assert.ok(roots.hermes.includes(dir), dir);
    assert.ok(roots.hermes.includes(path.join(dir, 'profiles/user')), dir);
  }
  env.HERMES_HOME = homes[1];
  assert.deepEqual(clientWatchCandidates('hermes', options).hermes, [homes[1], path.join(homes[1], 'profiles/user')]);
});

test('additional literal home paths in scanner.rs stay covered by a JS watch', t => {
  const options = fixture(t);
  const { homeDir } = options;
  mkdir(homeDir, path.join(homeDir, '.omo/agent/projects/demo/senpi-task/children'));
  // Include Windows-only Goose. Normalize the separator used by the simulated
  // Windows providers before comparing with the Rust slash-joined literals.
  const dirs = new Set();
  for (const platform of new Set([process.platform, 'win32'])) {
    const candidates = clientWatchCandidates(CLIENT_IDS.join(','), { ...options, platform });
    for (const dir of Object.values(candidates).flat()) {
      dirs.add(path.relative(homeDir, dir.replaceAll('\\', path.sep)).split(path.sep).join('/'));
    }
  }
  // These are literal home paths and format!("{}/...", home_dir) paths.
  // Dynamic sources such as Orca accounts need fixtures above. Configured
  // cc-mirror variants and scanner.opencodeDbPaths are scan-only. They can
  // point outside the built-in trees and require explicit custom watches.
  const paths = [...scanner.matchAll(/"(?:\{\}\/)?((?:\.[\w-]+|Library|AppData)\/[^"{}]+)"/g)].map(m => m[1]);
  assert.ok(paths.includes('.workbuddy-ai/projects'), 'failed to extract supplementary roots');
  const exceptions = new Set([
    '.gjc/agent/sessions', 'AppData/Local/crush/projects.json', // engine-only
    '.prime/agent/settings.json' // sessionDir configuration, not usage
  ]);
  for (const relative of new Set(paths)) {
    // Kiro checkpoint trees are deliberately interval-only. CodeBuddy's
    // shared editor logs, WorkBuddy's DB and Proma's index also stay off-watch.
    if (exceptions.has(relative) || relative.endsWith('/globalStorage/kiro.kiroagent')) continue;
    const dir = /\.(db|sqlite3?)$/.test(relative) ? path.posix.dirname(relative) : relative;
    // A base such as .config/tokscale/headless is watched via per-client children.
    assert.ok(dirs.has(dir) || [...dirs].some(d => d.startsWith(dir + '/')), 'unwatched scanner path: ' + relative);
  }
});
