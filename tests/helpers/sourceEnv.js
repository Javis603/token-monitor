'use strict';

// The developer's own shell is an input to every assertion about source roots.
// The collector follows tokscale in honouring XDG_DATA_HOME, CODEX_HOME, the
// CLINE_* family and friends, so a machine that exports any of them resolves
// fixture roots somewhere else and fails these tests on a correct build — seven
// of them did, on a branch whose CI was green because no runner exports these.
//
// Clearing them per test keeps the assertions exact. Widening the assertions
// instead would drop the coverage they exist for, and is the tempting fix for
// whoever hits this next.
const SOURCE_ENV_KEYS = Object.freeze([
  // Tokscale's effective home, not just its XDG roots: paths::home_dir() prefers
  // an absolute native $HOME on Windows over the Win32 profile, and resolves
  // its home-rooted sources through that result. A test that stubs os.homedir()
  // is still exposed to a real $HOME on a Windows runner, so the variable has to
  // be cleared like the rest of this list.
  'HOME',
  'USERPROFILE',
  // Windows sources under %APPDATA% and %LOCALAPPDATA% resolve through these
  // before the stubbed home, so a developer's real VS Code, Zed or Kiro data
  // would answer for the fixture.
  'APPDATA',
  'LOCALAPPDATA',
  'XDG_DATA_HOME',
  'COPILOT_HOME',
  'COPILOT_OTEL_FILE_EXPORTER_PATH',
  'CODEX_HOME',
  'TOKSCALE_HEADLESS_DIR',
  'TOKSCALE_CONFIG_DIR',
  'CLINE_SESSION_DATA_DIR',
  'CLINE_DATA_DIR',
  'CLINE_DIR',
  'GROK_HOME',
  'GOOSE_PATH_ROOT',
  'KIMI_CODE_HOME',
  'GEMINI_CLI_HOME',
  'ANTIGRAVITY_HOME',
  'ANTIGRAVITY_DATA_DIR',
  'HERMES_HOME',
  'VIBE_HOME',
  'RAVEN_HOME',
  'UNSLOTH_STUDIO_HOME',
  'SENPI_CODING_AGENT_DIR',
  'SENPI_CODING_AGENT_SESSION_DIR'
]);

// Applied to a whole file rather than case by case, so a test added later is
// hermetic by default instead of by remembering. A case that wants one of these
// set assigns it inside the test; the real value is restored afterwards.
function installSourceEnvGuard(test, keys = SOURCE_ENV_KEYS) {
  let saved = null;
  test.beforeEach(() => {
    saved = new Map(keys.map((key) => [key, process.env[key]]));
    for (const key of keys) delete process.env[key];
  });
  test.afterEach(() => {
    for (const [key, previous] of saved || []) {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
    saved = null;
  });
}

module.exports = { SOURCE_ENV_KEYS, installSourceEnvGuard };
