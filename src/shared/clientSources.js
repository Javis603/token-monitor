'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { simpleHostSourceRoots } = require('./clientSourceRegistration');
const { additionalAntigravityExtensionDirs, normalizeCustomScanPaths } = require('./customScanPaths');
const {
  ANTIGRAVITY_ACP_SOURCE_ID,
  discoverAntigravityAcpPaths,
  discoverOrcaCodexHomes,
  discoverOrcaOpenCodeDataDirs
} = require('./providers/antigravity/acpPaths');
const { tokscaleConfigDir, tokscaleHomeDir } = require('./tokscaleConfig');
const { claudeSessionRoots } = require('./providers/claude/paths');
const { hermesProfileWatchDirs, resolveHermesHome } = require('./providers/hermes/profiles');
const { kimiCodeSessionsHome, kimiWorkSessionsRoots } = require('./providers/kimi/sessionMetadata');
const { catpawDataSources, nativeWindowsFolders } = require('./providers/catpaw/paths');
const { primeAgentSessionRoots } = require('./providers/prime-agent/paths');
const { MCODE_SOURCE_CHECK_ID, mcodeSessionDirs } = require('./providers/mcode/paths');
const { resolveReasonixStatsDir, REASONIX_SOURCE_CHECK_ID } = require('./providers/reasonix/paths');
const { resolveDshSessionsDir, DSH_SOURCE_CHECK_ID } = require('./providers/dsh/paths');
const {
  DEVIN_CLI_SOURCE_CHECK_ID,
  DEVIN_CLI_SESSIONS_CHECK_ID,
  DEVIN_DESKTOP_SOURCE_CHECK_ID,
  devinCliDbDirs,
  devinDesktopAcpDirs
} = require('./providers/devin/paths');
const { cursorCacheDir } = require('./providers/cursor/usageEvents');
const { senpiWatchSources } = require('./providers/senpi/paths');

// Windows only: libuv asserts that the filename ReadDirectoryChangesW hands
// back starts with the directory string it was given, and calls abort() when it
// does not (src/win/fs-event.c). An 8.3 short path such as C:\Users\RUNNER~1\…
// is reported back in its long form and trips exactly that assert, taking the
// whole process down. That is a native abort, so handleWatchError can never see
// it and the polling fallback cannot save us — the only guard is to hand
// chokidar the canonical long path in the first place. Junctions reach the same
// assert by the same route. Identity off Windows, so watch roots elsewhere stay
// byte-identical to the paths tokscale reads.
function canonicalWatchPath(dir) {
  if (process.platform !== 'win32') return dir;
  try { return fs.realpathSync.native(dir); }
  catch (_) { return dir; }
}

// The exporter file may not exist when the watcher starts, so canonicalise its
// existing parent and append the original basename instead of realpathing the
// file itself. This keeps exact-file matching in the same path space as the
// canonical directory root handed to chokidar on Windows.
function canonicalWatchFilePath(file) {
  return path.join(path.resolve(canonicalWatchPath(path.dirname(file))), path.basename(file));
}

function nonBlankEnvPath(name, fallback, env = process.env) {
  const value = env[name];
  return typeof value === 'string' && value.trim() ? value : fallback;
}

// Match the engine's GeminiHome resolution. Older installations point the
// override directly at .gemini. Antigravity always uses the raw override.
function geminiSessionsDir(home, env) {
  const root = nonBlankEnvPath('GEMINI_CLI_HOME', null, env);
  const current = path.join(root || home, '.gemini', 'tmp');
  if (!root) return current;
  const isDirectory = (dir) => {
    try { return fs.statSync(dir).isDirectory(); }
    catch { return false; }
  };
  const legacy = path.join(root, 'tmp');
  return !isDirectory(current) && isDirectory(legacy) ? legacy : current;
}

function absoluteEnvPath(name, fallback, env = process.env) {
  const value = env[name];
  return typeof value === 'string' && path.isAbsolute(value) ? value : fallback;
}

function gooseSessionFiles({ homeDir, platform, env, windowsFolders }) {
  const root = env.GOOSE_PATH_ROOT;
  // Rust Windows Path::is_absolute requires a prefix as well as a root;
  // Node also accepts root-relative paths such as \\goose, which Goose ignores.
  const absoluteRoot = typeof root === 'string' && path.isAbsolute(root)
    && (process.platform !== 'win32' || path.win32.parse(root).root.length > 1);
  if (absoluteRoot) return [path.join(root, 'data', 'sessions', 'sessions.db')];

  const home = tokscaleHomeDir({ env, platform, homeDir });
  const files = [];
  if (platform === 'win32') {
    const configuredRoaming = typeof env.APPDATA === 'string' && env.APPDATA.length > 0;
    if (configuredRoaming) {
      files.push(path.resolve(env.APPDATA, 'Block', 'goose', 'data', 'sessions', 'sessions.db'));
    } else {
      const native = windowsFolders || nativeWindowsFolders();
      const profile = native.profile || homeDir;
      const roaming = native.roaming || path.join(profile, 'AppData', 'Roaming');
      const desktopHome = typeof env.HOME === 'string' && env.HOME.length > 0 ? env.HOME : profile;
      files.push(
        path.resolve(roaming, 'Block', 'goose', 'data', 'sessions', 'sessions.db'),
        path.resolve(desktopHome, 'AppData', 'Roaming', 'Block', 'goose', 'data', 'sessions', 'sessions.db')
      );
    }
  }
  // Keep every default candidate eligible for watching, so DB creation in an
  // existing watched parent is discovered. A valid override stays exclusive.
  files.push(
    path.resolve(xdgDataHome(home, env), 'goose', 'sessions', 'sessions.db'),
    path.join(home, 'Library', 'Application Support', 'goose', 'sessions', 'sessions.db'),
    path.join(home, 'Library', 'Application Support', 'Block', 'goose', 'sessions', 'sessions.db'),
    path.join(home, '.local', 'share', 'Block', 'goose', 'sessions', 'sessions.db')
  );
  return [...new Set(files)];
}

function cherryStudioTranscriptRoots({ homeDir, platform = process.platform, env = process.env } = {}) {
  const profile = homeDir || os.homedir();
  const home = tokscaleHomeDir({ env, platform, homeDir: profile });
  // PathRoot::AppData follows a redirected Windows HOME, but the profile
  // itself can have a separate roaming folder (including via an 8.3 alias).
  const redirected = platform === 'win32' && home !== profile
    && path.win32.relative(canonicalWatchPath(home), canonicalWatchPath(profile)) !== '';
  const appDataRoot = platform === 'win32'
    ? nonBlankEnvPath('APPDATA', path.join(home, 'AppData', 'Roaming'), redirected ? {} : env)
    : platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support')
      : absoluteEnvPath('XDG_CONFIG_HOME', path.join(home, '.config'), env);
  return [
    ['cherrystudio-transcripts', path.join(appDataRoot, 'CherryStudio', 'Data', 'Agents', '.claude', 'projects')],
    ['cherrystudio-transcripts', path.join(appDataRoot, 'CherryStudio', '.claude', 'projects')]
  ];
}

// `env` is threaded through rather than read off process.env here: every other
// resolver in clientSourceRoots() takes the caller's injected env, and a scan of
// this function that reached for the real environment would resolve a different
// root than the one its caller passed in.
function xdgDataHome(home, env = process.env) {
  return nonBlankEnvPath('XDG_DATA_HOME', path.join(home, '.local', 'share'), env);
}

// Where tokscale looks for captured `codex exec --json` output. Both defaults
// are scanned on every platform — upstream pushes them with no cfg gate, so the
// Application Support one is not a macOS variant of the .config one — and
// TOKSCALE_HEADLESS_DIR replaces the pair rather than adding to it
// (scanner.rs `headless_roots_with_env_strategy`). Neither default follows
// XDG_CONFIG_HOME: upstream spells the .config path as a literal.
//
// `optional` marks a root whose absence carries no information. Nobody has
// these unless they opted into a capture workflow, so the diagnostics panel
// hides them when they are missing rather than showing them struck through
// beside a real "Codex wrote nothing here". A configured root is the opposite:
// the user named that path, so its absence is exactly what they want to see.
function tokscaleHeadlessRoots(home, env) {
  const configured = nonBlankEnvPath('TOKSCALE_HEADLESS_DIR', null, env);
  if (configured) return [{ dir: configured, optional: false }];
  return [
    { dir: path.join(home, '.config', 'tokscale', 'headless'), optional: true },
    { dir: path.join(home, 'Library', 'Application Support', 'tokscale', 'headless'), optional: true }
  ];
}

function copilotExporterPath(env = process.env) {
  const configured = Object.hasOwn(env, 'COPILOT_OTEL_FILE_EXPORTER_PATH')
    ? env.COPILOT_OTEL_FILE_EXPORTER_PATH
    : process.env.COPILOT_OTEL_FILE_EXPORTER_PATH;
  if (typeof configured !== 'string') return null;
  const trimmed = configured.trim();
  return trimmed ? path.resolve(trimmed) : null;
}

function hasWatchableParent(file) {
  return path.dirname(file) !== path.parse(file).root;
}

// The one derivation of the custom Copilot OTel exporter, shared by the source
// table, the watcher's ignore matcher and the attribution map. It used to exist
// in two places that canonicalised differently before comparing against
// ~/.copilot/otel, and the two answers diverge as soon as any part of that path
// is a symlink — which either leaves the exporter's parent watched with no
// pruning at all, or silently drops the exporter's own events.
//
// tokscale reads exactly the file this env var names (`path.is_file()`, no glob,
// no directory walk), so the watch is pinned to that one file. Anything under
// `$COPILOT_HOME/otel` (default `~/.copilot/otel`) is already covered recursively
// and returns null here.
function copilotExporterWatch(home, env = process.env, platform = process.platform) {
  const file = copilotExporterPath(env);
  if (!file || !hasWatchableParent(file)) return null;
  const copilotHome = nonBlankEnvPath('COPILOT_HOME', path.join(tokscaleHomeDir({ env, platform, homeDir: home }), '.copilot'), env);
  const otelRoot = path.resolve(canonicalWatchPath(path.join(copilotHome, 'otel')));
  const canonicalFile = canonicalWatchFilePath(file);
  if (canonicalFile.startsWith(otelRoot + path.sep)) return null;
  const parent = path.dirname(canonicalFile);
  let observedAlias;
  function matches(resolved) {
    if (resolved === canonicalFile) return true;
    if (path.dirname(resolved) !== parent) return false;
    try {
      const configured = fs.lstatSync(canonicalFile, { bigint: true, throwIfNoEntry: false });
      if (!configured && resolved !== observedAlias) return false;
      const reported = fs.lstatSync(resolved, { bigint: true, throwIfNoEntry: false });
      // Chokidar reports the directory entry's spelling even when the configured
      // spelling resolves to the same file. Use the volume's name rules and
      // distinguish separate directory entries that hard-link the same inode.
      if (configured && reported && configured.dev === reported.dev && configured.ino === reported.ino
        && (reported.nlink === 1n || fs.realpathSync.native(canonicalFile) === fs.realpathSync.native(resolved))) {
        observedAlias = resolved;
        return true;
      }
      // Preserve unlink for an alias we actually saw the filesystem resolve.
      return !configured && !reported && resolved === observedAlias;
    } catch (_) { return false; }
  }
  function rememberExistingAlias() {
    try {
      const stat = fs.lstatSync(canonicalFile, { throwIfNoEntry: false });
      if (!stat) return;
      if (!stat.isSymbolicLink()) {
        matches(path.join(parent, path.basename(fs.realpathSync.native(canonicalFile))));
        return;
      }
      // A symlink's realpath names its target, so look up the watched entry
      // itself. This is only needed when starting a watch on a symlink.
      const siblings = fs.opendirSync(parent);
      try {
        for (let entry = siblings.readSync(); entry; entry = siblings.readSync()) {
          if (matches(path.join(parent, entry.name))) break;
        }
      } finally { siblings.closeSync(); }
    } catch (_) { /* The exporter can disappear while the watcher starts. */ }
  }
  return { file, canonicalFile, dir: path.dirname(file), matches, rememberExistingAlias };
}

function clineCliSessionRoot(home, env) {
  const sessionDataDir = nonBlankEnvPath('CLINE_SESSION_DATA_DIR', null, env);
  if (sessionDataDir) return sessionDataDir;
  const dataDir = nonBlankEnvPath('CLINE_DATA_DIR', null, env);
  if (dataDir) return path.join(dataDir, 'sessions');
  const clineDir = nonBlankEnvPath('CLINE_DIR', null, env);
  if (clineDir) return path.join(clineDir, 'data', 'sessions');
  return path.join(home, '.cline', 'data', 'sessions');
}

// Per-client data-dir candidates, keyed by client. The collector projects these
// into detection status and, after interval-only/self-synced filtering, the
// chokidar watch list; it adds native Cursor and Antigravity source roots separately.
// The roots are tagged with a stable id for their *kind*. One id may
// cover several paths: Copilot's workspaceStorage has a variant per platform and
// Kiro's IDE globalStorage has four, but "the VS Code workspace storage is
// missing" is the useful statement, not which spelling was probed. Absolute
// paths contain the user's home directory and never leave this process, so a
// health record carries the id instead — CLIENT_SOURCE_CHECK_IDS in
// clientHealth.js is the allowlist every id here must appear in.
function clientSourceRoots(clientsCsv, options = {}) {
  const profile = options.homeDir || os.homedir();
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  // tm-core paths::home_dir() prefers an absolute Windows HOME. Keep the
  // original profile for native folder lookups and profile-only ACP roots.
  const home = tokscaleHomeDir({ env, platform, homeDir: profile });
  const enabled = new Set(String(clientsCsv || '').split(',').map((value) => value.trim().toLowerCase()).filter(Boolean));
  const byClient = {};
  const add = (client, ...roots) => {
    if (enabled.has(client)) {
      byClient[client] = roots.map(([id, dir, sourcePath, optional, custom]) => ({
        id,
        dir,
        ...(sourcePath ? { sourcePath } : {}),
        ...(optional ? { optional: true } : {}),
        ...(custom ? { custom: true } : {})
      }));
    }
  };
  const claudeRoots = claudeSessionRoots({ homeDir: home, env });
  add('claude', ['claude-projects', claudeRoots.projects], ['claude-transcripts', claudeRoots.transcripts],
    ...simpleHostSourceRoots('claude', home)
      .map(([id, dir]) => [id, dir, null, true]));
  const codexHome = nonBlankEnvPath('CODEX_HOME', path.join(home, '.codex'), env);
  const orcaCodexHomes = enabled.has('codex')
    ? discoverOrcaCodexHomes({ ...options, homeDir: profile, env, platform })
    : [];
  add(
    'codex',
    ['codex-sessions', path.join(codexHome, 'sessions')],
    ['codex-sessions', path.join(codexHome, 'archived_sessions')],
    ...orcaCodexHomes.flatMap((dir) => [
      ['codex-sessions', path.join(dir, 'sessions'), null, true],
      ['codex-sessions', path.join(dir, 'archived_sessions'), null, true]
    ]),
    ...tokscaleHeadlessRoots(home, env).map(({ dir, optional }) => ['codex-sessions', path.join(dir, 'codex'), null, optional])
  );
  if (enabled.has('hermes')) {
    // scanner.rs hermes_home_candidates reads every default store, including
    // profiles in a second home. An explicit HERMES_HOME scopes the scan.
    const homes = new Set([resolveHermesHome({ env, homeDir: home, platform })]);
    if (!nonBlankEnvPath('HERMES_HOME', null, env)) {
      homes.add(path.join(home, '.hermes'));
      if (platform === 'win32' && env.LOCALAPPDATA) homes.add(path.join(env.LOCALAPPDATA, 'hermes'));
      homes.add(path.join(home, 'AppData', 'Local', 'hermes'));
    }
    add('hermes', ...[...homes].flatMap((dir, index) => [
      ['hermes-home', dir, null, index > 0],
      ...hermesProfileWatchDirs(dir).map((profileDir) => ['hermes-profile', profileDir])
    ]));
  }
  add('jcode', ['jcode-sessions', path.join(nonBlankEnvPath('JCODE_HOME', path.join(home, '.jcode'), env), 'sessions')]);
  if (enabled.has('prime-agent')) {
    const [sessions, artifacts] = primeAgentSessionRoots({ homeDir: home, env });
    add('prime-agent', ['prime-agent-sessions', sessions], ['prime-agent-artifacts', artifacts]);
  }
  // Only PathRoot::XdgData and platform data lookups follow XDG_DATA_HOME.
  // Kiro's CLI database, for example, uses a literal .local/share path.
  const xdgHome = xdgDataHome(home, env);
  add('junie', ...simpleHostSourceRoots('junie', home));
  add('opencodereview', ...simpleHostSourceRoots('opencodereview', home));
  add('raven', ['raven-telemetry', path.join(nonBlankEnvPath('RAVEN_HOME', path.join(home, '.raven'), env), 'telemetry')]);
  add('augment', ...simpleHostSourceRoots('augment', home));
  const gooseFiles = enabled.has('goose')
    ? gooseSessionFiles({ homeDir: profile, platform, env, windowsFolders: options.windowsFolders }) : [];
  add('goose', ...gooseFiles.map((file) => ['goose-db', path.dirname(file), file]));
  add('mistral', ['mistral-sessions', path.join(nonBlankEnvPath('VIBE_HOME', path.join(home, '.vibe'), env), 'logs', 'session')]);
  const orcaOpenCodeDirs = enabled.has('opencode')
    ? discoverOrcaOpenCodeDataDirs({ ...options, homeDir: profile, env, platform })
    : [];
  add(
    'opencode',
    ['opencode-data', path.join(xdgHome, 'opencode')],
    ...orcaOpenCodeDirs.map((dir) => ['opencode-data', dir, null, true])
  );
  // The legacy stores also contain live transcripts and agent databases.
  add('openclaw', ...['.openclaw', '.clawdbot', '.moltbot', '.moldbot'].map((name, index) =>
    ['openclaw-agents', path.join(home, name, 'agents'), null, index > 0]));
  // The sync cache is config-derived; legacy local threads stay XDG-data
  // derived. Token Monitor reads both, but only watches the legacy source.
  add('amp',
    ['amp-threads', path.join(xdgHome, 'amp', 'threads')],
    ['amp-threads', path.join(tokscaleConfigDir({ env, platform, homeDir: home }), 'amp-cache', 'threads'), null, true]);
  // Droid (Factory): tokscale reads the home-relative ~/.factory/sessions tree on
  // every platform (clients.rs PathRoot::Home). The Factory desktop app is an
  // Electron shell over the same bundled droid kernel and keeps no session data
  // of its own, so this one root covers both.
  add('droid', ...simpleHostSourceRoots('droid', home));
  // Both caches honour TOKSCALE_CONFIG_DIR. Cursor defaults to ~/.config/tokscale
  // on every platform; Antigravity uses the platform-aware tokscaleConfigDir().
  const tokscaleConfigRoot = tokscaleConfigDir({ env, platform, homeDir: home });
  add('cursor', ['tokscale-cursor-cache', cursorCacheDir({ env, platform, homeDir: home })]);
  add('antigravity',
    ['tokscale-antigravity-cache', path.join(tokscaleConfigRoot, 'antigravity-cache')],
    ['antigravity-extension-data', path.join(profile, '.gemini', 'antigravity', 'conversations')]);
  if (byClient.antigravity) {
    for (const dir of additionalAntigravityExtensionDirs({ ...options, homeDir: profile, env, platform })) {
      byClient.antigravity.push({ id: 'antigravity-extension-data', dir, optional: true });
    }
    const dirs = options.antigravityAcpPaths ?? discoverAntigravityAcpPaths({ ...options, homeDir: profile, env, platform });
    byClient.antigravity.push(...dirs.map(dir => ({ id: ANTIGRAVITY_ACP_SOURCE_ID, dir, optional: true })));
  }
  // Antigravity keeps its own roots under this home; do not watch `.gemini` itself.
  if (enabled.has('gemini')) add('gemini', ['gemini-sessions', geminiSessionsDir(home, env)]);
  // A whitespace-only KIMI_CODE_HOME counts as unset, matching tokscale: it
  // joins `sessions` onto the raw value, so a blank export would resolve to the
  // root-level /sessions and hide the real one.
  const kimiCodeRoot = kimiCodeSessionsHome(home, { env });
  const kimiWorkRoots = kimiWorkSessionsRoots(home, platform, env);
  add(
    'kimi',
    ['kimi-sessions', path.join(home, '.kimi', 'sessions')],
    ['kimi-code-sessions', kimiCodeRoot],
    ...kimiWorkRoots.map((root) => ['kimi-code-sessions', root, null, true])
  );
  add('qwen', ...simpleHostSourceRoots('qwen', home));
  const grokHome = nonBlankEnvPath('GROK_HOME', path.join(home, '.grok'), env);
  add(
    'grok',
    ['grok-sessions', path.join(grokHome, 'sessions')],
    ['grok-sessions', path.join(grokHome, 'agent-host', 'sessions'), null, true],
    ['grok-unified-log', path.join(grokHome, 'logs'), path.join(grokHome, 'logs', 'unified.jsonl')]
  );
  // Tokscale 4.5.2 also parses VS Code Copilot Chat JSONL under each
  // workspaceStorage/*/chatSessions directory. Watch the workspaceStorage roots
  // so newly created workspaces are picked up; watchIgnoreMatcher prunes every
  // sibling except chatSessions + workspace.json to keep polling bounded.
  const copilotWorkspaceRoots = [
    path.join(home, 'Library', 'Application Support', 'Code', 'User', 'workspaceStorage'),
    path.join(home, '.config', 'Code', 'User', 'workspaceStorage'),
    ...(platform === 'win32'
      ? [path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Code', 'User', 'workspaceStorage')]
      : []),
    path.join(home, 'AppData', 'Roaming', 'Code', 'User', 'workspaceStorage')
  ];
  const copilotHome = nonBlankEnvPath('COPILOT_HOME', path.join(home, '.copilot'), env);
  const copilotOtelRoot = path.join(copilotHome, 'otel');
  const copilotRoots = [
    ['copilot-otel', copilotOtelRoot],
    ['copilot-session-state', path.join(copilotHome, 'session-state')],
    ['copilot-data', copilotHome, path.join(copilotHome, 'data.db')],
    ['copilot-session-store', copilotHome, path.join(copilotHome, 'session-store.db')],
    ...[...new Set(copilotWorkspaceRoots)].map((dir) => ['vscode-workspace-storage', dir]),
    ...[...new Set(copilotWorkspaceRoots)].map((dir) => [
      'vscode-empty-window-sessions', path.join(path.dirname(dir), 'globalStorage', 'emptyWindowChatSessions')
    ])
  ];
  // The parent is the watch root because the exporter file may not exist yet;
  // the exact file is the source. watchAttributionRootsForClients() keeps that
  // parent from becoming a copilot attribution prefix — it is an arbitrary
  // user-chosen directory and can be $HOME.
  const exporter = copilotExporterWatch(home, env, platform);
  if (exporter) copilotRoots.push(['copilot-otel-exporter', exporter.dir, exporter.file]);
  add('copilot', ...copilotRoots);
  // Pi and Oh My Pi have separate, fixed transcript roots. Pi Roam
  // additionally scans all three profile layouts, including copied homes.
  if (enabled.has('pi')) {
    const roam = new Set([
      path.join(home, 'Library', 'Application Support', 'Pi', 'pis'),
      path.join(home, 'AppData', 'Local', 'Pi', 'pis'),
      path.join(xdgHome, 'pi', 'pis')
    ]);
    if (platform === 'win32' && env.LOCALAPPDATA) roam.add(path.join(env.LOCALAPPDATA, 'Pi', 'pis'));
    add('pi', ...simpleHostSourceRoots('pi', home),
      ...[...roam].map(dir => ['pi-sessions', dir, null, true]));
  }
  add('omp', ...simpleHostSourceRoots('omp', home));
  if (enabled.has('senpi')) add('senpi', ...(options.senpiSources || senpiWatchSources({ ...options, homeDir: home, env, platform })).roots);
  // Zed: tokscale reads the XdgData root on every platform AND the native macOS
  // (Application Support) / Windows (LOCALAPPDATA) roots (see tokscale scanner.rs
  // cfg(macos)/cfg(windows) blocks) — watch all three so native mac/win users get
  // seconds-level refresh and a correct waiting/missing status.
  add(
    'zed',
    ['zed-threads', path.join(xdgHome, 'zed', 'threads')],
    ['zed-threads', path.join(home, 'Library', 'Application Support', 'Zed', 'threads')],
    ['zed-threads', path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Zed', 'threads')]
  );
  // scanner.rs additional_vscode_task_roots keeps the home-relative
  // Roaming tree even when Windows also supplies a separate APPDATA.
  const vscodeTaskRoots = (id, extension) => {
    const suffix = path.join('User', 'globalStorage', extension, 'tasks');
    const dirs = new Set([
      path.join(home, '.config', 'Code', suffix),
      path.join(home, '.vscode-server', 'data', suffix),
      path.join(home, 'Library', 'Application Support', 'Code', suffix),
      path.join(home, 'AppData', 'Roaming', 'Code', suffix)
    ]);
    if (platform === 'win32' && env.APPDATA) dirs.add(path.join(env.APPDATA, 'Code', suffix));
    return [...dirs].map(dir => [id, dir]);
  };
  add(
    'kilo',
    ['kilo-db', path.join(xdgHome, 'kilo'), path.join(xdgHome, 'kilo', 'kilo.db')],
    ...vscodeTaskRoots('kilocode-tasks', 'kilocode.kilo-code')
  );
  add('commandcode', ...simpleHostSourceRoots('commandcode', home));
  // MiMo: tokscale 4.8.0 unions the XDG data dir with orca's hook-sandbox
  // copy (scanner.rs `discover_micode_dbs_in_dirs`), and that copy can hold
  // sessions the XDG one is missing. Watch both so an orca-driven install still
  // refreshes in seconds; the orca root only exists on macOS in practice and a
  // missing dir is dropped by watchClientRootsForClients.
  add(
    'mimo',
    ['mimocode-data', path.join(xdgHome, 'mimocode')],
    ['mimocode-orca-data', path.join(home, 'Library', 'Application Support', 'orca', 'mimocode-hooks', 'shared', 'data')]
  );
  add('muse', ['muse-sessions', path.join(xdgHome, 'muse', 'sessions')]);
  const zcodeDbDir = path.join(home, '.zcode', 'cli', 'db');
  add(
    'zcode',
    ['zcode-projects', path.join(home, '.zcode', 'projects')],
    ['zcode-cli-db', zcodeDbDir, path.join(zcodeDbDir, 'db.sqlite')]
  );
  // CodeBuddy (Tencent): tokscale reads the home-relative CLI/WebUI JSONL dir on
  // every platform, plus the IDE / VS Code extension logs under a platform-
  // specific CodeBuddyExtension/Logs root (scanner.rs). Watch both so CLI and
  // IDE usage each refresh in seconds; the shared Code/logs tree is deliberately
  // not watched (too broad for polling — full ticks still scan it). No --home
  // host-DB fallback, so every root is safe to watch cross-platform.
  // Two extension-log roots, because tokscale scans two (scanner.rs). It seeds
  // the list with the home-relative Windows-shaped path on EVERY platform, and
  // only then adds the native `dirs::data_local_dir()` root — so a home carried
  // over from Windows is scanned on macOS/Linux too, and watching only the
  // native one would let the periodic scan see usage the watcher never does.
  //
  // `dirs::data_local_dir()` is %LOCALAPPDATA% on Windows, Application Support
  // on macOS, and the XDG data home on Linux, so the Linux arm follows
  // XDG_DATA_HOME rather than a hardcoded .local/share. Being a `dirs` lookup
  // rather than a path literal is why it does not appear in tokscale's strings.
  //
  // On Windows the two normally resolve to the same directory and the Set
  // collapses them; elsewhere watchClientRootsForClients drops whichever is
  // absent, which is the usual case for the Windows-shaped one.
  const codebuddyExtLogRoots = [
    path.join(home, 'AppData', 'Local', 'CodeBuddyExtension', 'Logs'),
    platform === 'win32'
      ? path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'CodeBuddyExtension', 'Logs')
      : platform === 'darwin'
        ? path.join(home, 'Library', 'Application Support', 'CodeBuddyExtension', 'Logs')
        : path.join(xdgHome, 'CodeBuddyExtension', 'Logs')
  ];
  add(
    'codebuddy',
    ['codebuddy-projects', path.join(home, '.codebuddy', 'projects')],
    ...[...new Set(codebuddyExtLogRoots)].map((dir) => ['codebuddy-extension-logs', dir])
  );
  // WorkBuddy (Tencent): watch only the detailed session dirs (projects/*.jsonl,
  // the preferred source) — not the whole app homes, whose config / auth churn
  // would add polling load and spurious ticks with no usage change. WorkBuddy
  // 5.5 moved to ~/.workbuddy-ai; keep the legacy ~/.workbuddy root because
  // tokscale 4.17.0 still scans both. A db-only install still refreshes via the
  // periodic full tick; the WSL markers stay broader so those homes are found.
  add(
    'workbuddy',
    ['workbuddy-projects', path.join(home, '.workbuddy', 'projects')],
    ['workbuddy-projects', path.join(home, '.workbuddy-ai', 'projects')]
  );
  // Proma — tokscale reads the Agent journals and both SDK transcript trees of
  // the release (.proma) and dev (.proma-dev) homes under its effective home.
  // The optional agent-sessions.json index beside them is linking metadata,
  // not usage, and is left to the periodic full tick rather than watching the
  // whole home with its config and credentials.
  add('proma', ...['.proma', '.proma-dev'].flatMap((base) => (
    ['agent-sessions', path.join('sdk-config', 'sessions'), path.join('sdk-config', 'projects')]
      .map((dir) => ['proma-sessions', path.join(home, base, dir)])
  )));
  if (enabled.has('catpaw')) {
    const catpaw = catpawDataSources({ ...options, platform, env });
    add('catpaw',
      ...catpaw.roots.map((dir) => ['catpaw-data', dir]),
      ...catpaw.dbPaths.map((file) => ['catpaw-db', path.dirname(file), file])
    );
  }
  add('qoder', ['qoder-projects', path.join(nonBlankEnvPath('QODER_CONFIG_DIR', path.join(home, '.qoder'), env), 'projects')]);
  const qoderCnConfig = String(env.QODERCN_CONFIG_DIR || '').trim();
  const qoderCnProjects = String(env.TOKEN_MONITOR_QODER_CN_PROJECTS_PATH || '').trim();
  add('qodercn', ['qodercn-projects', qoderCnProjects ? path.resolve(qoderCnProjects)
    : qoderCnConfig ? path.resolve(qoderCnConfig, 'projects') : path.join(home, '.qoder-cn', 'projects')]);
  // MiniMax Code — upstream reads only captured `tokscale headless mcode exec`
  // streams; the fork adds the CLI and desktop runtime store from tokscale's
  // effective home (providers/mcode/paths.js). Only the default `.minimax`
  // store is expected; `.mavis`, profiles and captures are optional.
  add(
    'mcode',
    ...mcodeSessionDirs({ env, homeDir: home }).map((dir, index) => [MCODE_SOURCE_CHECK_ID, dir, null, index > 0]),
    ...tokscaleHeadlessRoots(home, env).map(({ dir, optional }) => [MCODE_SOURCE_CHECK_ID, path.join(dir, 'mcode'), null, optional])
  );
  add('reasonix', [
    REASONIX_SOURCE_CHECK_ID,
    resolveReasonixStatsDir({ env, homeDir: home, platform, cwdDir: options.cwdDir || process.cwd() })
  ]);
  // DeepSeek Harness (DSH) — zstd JSONL session transcripts at
  // `<dshHome>/sessions/` (default `~/.dsh`, overridable via `DSH_HOME`).
  add('dsh', [
    DSH_SOURCE_CHECK_ID,
    resolveDshSessionsDir({ env, homeDir: home, platform })
  ]);
  // Kiro (AWS): tokscale reads home-relative roots — the sessions tree used by
  // both CLI and IDE, the Kiro IDE globalStorage root (native macOS / Linux /
  // Windows), and the kiro-cli sqlite dir. None falls back to a host-absolute
  // path under --home (unlike Zed), so every root remains a valid source and
  // presence signal. GlobalStorage stays interval-only: the scanner still
  // traverses its checkpoint/index trees on every scan. The separate sessions
  // and SQLite roots retain live updates, with session snapshots unwatched.
  //
  // Note the deliberate Kiro-vs-kiro casing asymmetry below (do not "fix" it to
  // list both cases everywhere): tokscale scans both `Kiro` and `kiro` cased
  // globalStorage roots, but watchPathsForClients filters by dirExists, so the
  // COST of listing both differs by filesystem:
  //   - Linux/WSL (case-sensitive): a missing variant is filtered out at zero
  //     cost, and a real lowercase build is genuinely distinct — so list BOTH
  //     `.config/Kiro` and `.config/kiro` (free insurance for the case ambiguity
  //     that tokscale scanning both already signals exists in the wild).
  //   - macOS/Windows (case-insensitive): `Kiro` and `kiro` resolve to the SAME
  //     dir, so both would pass dirExists and double-watch one directory with no
  //     functional gain — so list only the canonical `Kiro` (it already resolves
  //     a lowercase install on these filesystems). Same reason zed lists one case.
  // Usage counting is unaffected either way: full scans run tokscale, which reads
  // every root; the watch list only governs refresh latency + the presence dot.
  add(
    'kiro',
    ['kiro-sessions', path.join(home, '.kiro', 'sessions')],
    ['kiro-ide-globalstorage', path.join(home, 'Library', 'Application Support', 'Kiro', 'User', 'globalStorage', 'kiro.kiroagent')],
    ['kiro-ide-globalstorage', path.join(home, '.config', 'Kiro', 'User', 'globalStorage', 'kiro.kiroagent')],
    ['kiro-ide-globalstorage', path.join(home, '.config', 'kiro', 'User', 'globalStorage', 'kiro.kiroagent')],
    ['kiro-ide-globalstorage', path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Kiro', 'User', 'globalStorage', 'kiro.kiroagent')],
    ['kiro-cli-data', path.join(home, '.local', 'share', 'kiro-cli')],
    ['kiro-cli-data', path.join(home, 'Library', 'Application Support', 'kiro-cli')]
  );
  add(
    'cline',
    ...vscodeTaskRoots('cline-tasks', 'saoudrizwan.claude-dev'),
    ['cline-cli-sessions', clineCliSessionRoot(home, env)]
  );
  // Cherry Studio (Electron desktop) writes standard Claude Code transcripts
  // under its per-user app-data directory: %APPDATA%\CherryStudio\.claude\
  // projects on Windows, ~/Library/Application Support/CherryStudio/.claude/
  // projects on macOS, and $XDG_CONFIG_HOME/CherryStudio/.claude/projects (or
  // ~/.config) on Linux — mirroring the `PathRoot::AppData` resolution in
  // tokscale's clients.rs. tokscale's dedicated cherrystudio parser reads
  // these files (deduping the same API call appended 3-4 times per streaming
  // response) and tags them as `cherrystudio`.
  //
  // Cherry Studio V2 (2026-08) moved live transcripts to
  // `<appdata>/CherryStudio/Data/Agents/.claude/projects`; the legacy root
  // keeps the pre-V2 snapshot. Both are watched; tokscale dedupes same-named
  // sessions (V2 copy wins, legacy fills in sessions V2 lacks).
  const cherryRoots = cherryStudioTranscriptRoots({ homeDir: profile, platform, env });
  const cherryDataDir = path.resolve(cherryRoots[1][1], '..', '..', 'Data');
  add(
    'cherrystudio',
    ...cherryRoots,
    ['cherrystudio-db', cherryDataDir, path.join(cherryDataDir, 'cherrystudio.sqlite')]
  );
  // LM Studio's OpenAI-compatible local server writes nested monthly `.log`
  // files under this root. Tokscale's PathRoot::EnvVar treats a blank override
  // as unset, so keep the watcher and source-health path on the same fallback.
  const lmStudioHome = nonBlankEnvPath('LM_STUDIO_HOME', path.join(home, '.lmstudio'), env);
  add('lmstudio', ['lmstudio-server-logs', path.join(lmStudioHome, 'server-logs')]);
  const unslothHome = nonBlankEnvPath('UNSLOTH_STUDIO_HOME', path.join(home, '.unsloth', 'studio'), env);
  add('unsloth', ['unsloth-db', unslothHome, path.join(unslothHome, 'studio.db')]);
  const devinRoots = {
    cli: devinCliDbDirs({ homeDir: home, platform, env }),
    desktop: devinDesktopAcpDirs({ homeDir: home, platform, env })
  };
  add(
    'devin',
    ...devinRoots.cli.map((dir) => [DEVIN_CLI_SOURCE_CHECK_ID, dir, path.join(dir, 'sessions.db')]),
    ...devinRoots.cli.map((dir) => [DEVIN_CLI_SESSIONS_CHECK_ID, (platform === 'win32' ? path.win32 : path.posix).join(dir, 'sessions')]),
    ...devinRoots.desktop.map((dir) => [DEVIN_DESKTOP_SOURCE_CHECK_ID, dir])
  );
  // fx (vercel-labs): one home-relative `~/.fx/sessions` tree on every
  // platform (clients.rs PathRoot::Home), holding per-session
  // `usage-v2.json` snapshots, v2 session logs and the shared `index.json` titles file.
  add('fx', ...simpleHostSourceRoots('fx', home));
  const customScanPaths = normalizeCustomScanPaths(options.customScanPaths, { platform });
  for (const [client, dirs] of Object.entries(customScanPaths)) {
    if (!enabled.has(client)) continue;
    const roots = byClient[client] || (byClient[client] = []);
    roots.push(...dirs.map((dir) => ({ id: 'custom-scan-path', dir, custom: true })));
  }
  return byClient;
}

// The Antigravity CLI's parse-local directory is watched and checked as a
// source; unlike the IDE cache, it is written by agy rather than our self-sync.
function antigravityCliDataDir({ homeDir = os.homedir(), env = process.env, platform = process.platform, useEnvRoot = true } = {}) {
  const home = useEnvRoot ? tokscaleHomeDir({ homeDir, env, platform }) : homeDir;
  const geminiHome = nonBlankEnvPath('GEMINI_CLI_HOME', path.join(home, '.gemini'), useEnvRoot ? env : {});
  return path.join(geminiHome, 'antigravity-cli', 'conversations');
}

module.exports = {
  additionalAntigravityExtensionDirs,
  antigravityCliDataDir,
  canonicalWatchPath,
  canonicalWatchFilePath,
  cherryStudioTranscriptRoots,
  clientSourceRoots,
  copilotExporterWatch
};
