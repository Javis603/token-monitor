'use strict';

const path = require('node:path');
const { devinCliDbDirs, devinDesktopAcpDirs } = require('./providers/devin/paths');

// WSL discovery markers are home-relative Linux paths in scan order. A hostCheckId
// marks only sources where the same path is a host directory on every platform;
// file sources, alternate roots and platform-specific paths remain explicit in
// clientSourceRoots().
// Upstream claude_desktop::storage_roots uses these home-relative paths on
// every OS, without APPDATA/XDG overrides. Keep WSL detection and host roots
// together; the scanner reads only the retained transcript trees and conversation
// store (Claude session titles separately read `claude-code-sessions/*/*/local_*.json`).
const CLAUDE_DESKTOP_APP_ROOTS = [
  'Library/Application Support/Claude',
  'AppData/Roaming/Claude',
  '.config/Claude'
];
const CLAUDE_DESKTOP_SOURCES = CLAUDE_DESKTOP_APP_ROOTS.flatMap((app) => [
  ...['local-agent-mode-sessions', 'claude-code-sessions'].map((name) => ({
    marker: `${app}/${name}`, client: 'claude', hostCheckId: 'claude-desktop-transcripts'
  })),
  ...['leveldb', 'blob'].map((extension) => ({
    marker: `${app}/IndexedDB/https_claude.ai_0.indexeddb.${extension}`,
    client: 'claude', hostCheckId: 'claude-desktop-cache'
  }))
]);

const SOURCE_MARKERS = [
  { marker: '.claude/projects', client: 'claude' },
  { marker: '.claude/transcripts', client: 'claude' },
  { marker: '.codex/sessions', client: 'codex' },
  { marker: '.local/share/opencode', client: 'opencode' },
  { marker: '.openclaw/agents', client: 'openclaw' },
  { marker: '.clawdbot/agents', client: 'openclaw' },
  { marker: '.moltbot/agents', client: 'openclaw' },
  { marker: '.moldbot/agents', client: 'openclaw' },
  { marker: '.local/share/goose/sessions/sessions.db', client: 'goose' },
  { marker: '.local/share/Block/goose/sessions/sessions.db', client: 'goose' },
  { marker: '.hermes', client: 'hermes' },
  { marker: '.kimi/sessions', client: 'kimi' },
  { marker: '.kimi-code/sessions', client: 'kimi' },
  { marker: '.qwen/projects', client: 'qwen', hostCheckId: 'qwen-projects' },
  { marker: '.grok/sessions', client: 'grok' },
  { marker: '.grok/agent-host/sessions', client: 'grok' },
  { marker: '.copilot/otel', client: 'copilot' },
  { marker: '.copilot/session-state', client: 'copilot' },
  // The CLI parse-local root belongs to the tracked Antigravity umbrella id.
  { marker: '.gemini/antigravity-cli/conversations', client: 'antigravity' },
  { marker: '.gemini/antigravity-acp/conversations', client: 'antigravity' },
  { marker: '.gemini/antigravity/conversations', client: 'antigravity' },
  { marker: '.gemini/antigravity-ide/conversations', client: 'antigravity' },
  { marker: '.gemini/antigravity-insiders/conversations', client: 'antigravity' },
  // Default Linux home only. Host paths resolve GEMINI_CLI_HOME in clientSources.js.
  { marker: '.gemini/tmp', client: 'gemini' },
  { marker: '.config/Code/User/globalStorage/saoudrizwan.claude-dev/tasks', client: 'cline' },
  { marker: '.vscode-server/data/User/globalStorage/saoudrizwan.claude-dev/tasks', client: 'cline' },
  { marker: '.local/share/amp/threads', client: 'amp' },
  { marker: '.config/tokscale/amp-cache/threads', client: 'amp' },
  { marker: '.pi/agent/sessions', client: 'pi', hostCheckId: 'pi-sessions' },
  { marker: '.omp/agent/sessions', client: 'omp', hostCheckId: 'omp-sessions' },
  { marker: '.omo/agent/projects', client: 'senpi' },
  { marker: '.omo/memory', client: 'senpi', hostCheckId: 'senpi-omo-memory' },
  { marker: '.config/Code/User/globalStorage/emptyWindowChatSessions', client: 'copilot' },
  { marker: '.omo/agent/sessions', client: 'senpi', hostCheckId: 'senpi-omo-sessions' },
  { marker: '.senpi/agent/sessions', client: 'senpi', hostCheckId: 'senpi-sessions' },
  { marker: '.omo/senpi-task', client: 'senpi', hostCheckId: 'senpi-task-children' },
  { marker: '.local/share/zed/threads/threads.db', client: 'zed' },
  { marker: '.local/share/kilo/kilo.db', client: 'kilo' },
  { marker: '.config/Code/User/globalStorage/kilocode.kilo-code/tasks', client: 'kilo' },
  { marker: 'Library/Application Support/Code/User/globalStorage/kilocode.kilo-code/tasks', client: 'kilo' },
  { marker: 'AppData/Roaming/Code/User/globalStorage/kilocode.kilo-code/tasks', client: 'kilo' },
  { marker: '.vscode-server/data/User/globalStorage/kilocode.kilo-code/tasks', client: 'kilo' },
  { marker: '.commandcode/projects', client: 'commandcode', hostCheckId: 'commandcode-projects' },
  { marker: '.dsh/sessions', client: 'dsh' },
  { marker: '.factory/sessions', client: 'droid', hostCheckId: 'droid-sessions' },
  { marker: '.local/share/mimocode/mimocode.db', client: 'mimo' },
  { marker: '.local/share/muse/sessions', client: 'muse' },
  { marker: '.zcode/projects', client: 'zcode' },
  { marker: '.zcode/cli/db', client: 'zcode' },
  { marker: '.kiro/sessions', client: 'kiro' },
  { marker: '.local/share/kiro-cli/data.sqlite3', client: 'kiro' },
  { marker: '.config/Kiro/User/globalStorage/kiro.kiroagent', client: 'kiro' },
  { marker: '.config/kiro/User/globalStorage/kiro.kiroagent', client: 'kiro' },
  { marker: '.codebuddy/projects', client: 'codebuddy' },
  { marker: '.workbuddy', client: 'workbuddy' },
  { marker: '.workbuddy-ai', client: 'workbuddy' },
  { marker: '.proma/agent-sessions', client: 'proma' },
  { marker: '.proma/sdk-config/sessions', client: 'proma' },
  { marker: '.proma/sdk-config/projects', client: 'proma' },
  { marker: '.proma-dev/agent-sessions', client: 'proma' },
  { marker: '.proma-dev/sdk-config/sessions', client: 'proma' },
  { marker: '.proma-dev/sdk-config/projects', client: 'proma' },
  { marker: '.lmstudio/server-logs', client: 'lmstudio' },
  { marker: '.unsloth/studio/studio.db', client: 'unsloth' },
  ...devinCliDbDirs().flatMap(dir => ['sessions.db', 'sessions'].map(name => ({
    marker: `${dir}/${name}`, client: 'devin'
  }))),
  ...devinDesktopAcpDirs().map(marker => ({ marker, client: 'devin' })),
  { marker: '.fx/sessions', client: 'fx', hostCheckId: 'fx-sessions' },
  { marker: '.minimax/v2/sessions', client: 'mcode' },
  { marker: '.mavis/v2/sessions', client: 'mcode' },
  { marker: '.vibe/logs/session', client: 'mistral' },
  { marker: '.prime/agent/sessions', client: 'prime-agent' },
  { marker: '.prime/agent/session-artifacts', client: 'prime-agent' },
  { marker: '.qoder/projects', client: 'qoder' },
  { marker: '.qoder-cn/projects', client: 'qodercn' },
  { marker: '.jcode/sessions', client: 'jcode' },
  { marker: '.junie/sessions', client: 'junie', hostCheckId: 'junie-sessions' },
  { marker: '.opencodereview/sessions', client: 'opencodereview', hostCheckId: 'opencodereview-sessions' },
  { marker: '.raven/telemetry', client: 'raven' },
  { marker: '.augment/sessions', client: 'augment', hostCheckId: 'augment-sessions' },
  { marker: '.stepcode/agent/sessions', client: 'stepcode', hostCheckId: 'stepcode-sessions' },
  ...CLAUDE_DESKTOP_SOURCES
];

const WSL_DATA_MARKERS = SOURCE_MARKERS.map(({ marker }) => marker);
const MARKER_CLIENTS = Object.fromEntries(SOURCE_MARKERS.map(({ marker, client }) => [marker, client]));

function simpleHostSourceRoots(client, home) {
  return SOURCE_MARKERS
    .filter((entry) => entry.client === client && entry.hostCheckId)
    .map(({ marker, hostCheckId }) => [hostCheckId, path.join(home, ...marker.split('/'))]);
}

module.exports = { CLAUDE_DESKTOP_APP_ROOTS, SOURCE_MARKERS, WSL_DATA_MARKERS, MARKER_CLIENTS, simpleHostSourceRoots };
