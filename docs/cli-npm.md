<p align="center">
  <a href="https://github.com/Javis603/token-monitor"><img src="https://raw.githubusercontent.com/Javis603/token-monitor/main/.github/assets/app.png" width="96" alt="Token Monitor"></a>
</p>

<h1 align="center">Token Monitor CLI</h1>

<p align="center"><em>One terminal dashboard for AI coding usage across your machines.</em></p>

<p align="center">
  <a href="https://github.com/Javis603/token-monitor"><img src="https://img.shields.io/github/stars/Javis603/token-monitor?label=Stars&amp;style=flat&amp;logo=github&amp;logoColor=eceff4&amp;labelColor=3b4252&amp;color=5e81ac" alt="GitHub Stars"></a>
  <a href="https://www.npmjs.com/package/token-monitor-cli"><img src="https://img.shields.io/npm/v/token-monitor-cli?label=npm&amp;logo=npm&amp;logoColor=white&amp;color=4c566a&amp;labelColor=3b4252" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/token-monitor-cli"><img src="https://img.shields.io/npm/dm/token-monitor-cli?color=4c566a&amp;labelColor=3b4252" alt="Monthly npm downloads"></a>
  <a href="https://nodejs.org/en/download"><img src="https://img.shields.io/badge/Node.js-22.22.0%2B-4c566a?logo=nodedotjs&amp;logoColor=white&amp;labelColor=3b4252" alt="Node.js 22.22.0 or later"></a>
  <a href="https://github.com/Javis603/token-monitor/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-MIT-4c566a?labelColor=3b4252" alt="MIT license"></a>
</p>

Track tokens, estimated API costs and available usage limits for Claude Code, Codex, Gemini CLI, Cursor and [other supported tools](https://github.com/Javis603/token-monitor#supported-tools). Run it on a laptop, a server or both. No desktop app required.

## Quick start

Install [Node.js](https://nodejs.org/en/download) 22.22.0 or later. On each Agent machine, quit the desktop widget and stop any running Agent or Agent service.

Switching from **Agent** to **Agent + Hub**? The first combined setup starts with your saved tools and collection settings. Choose title sharing separately for the new Hub. The two roles keep separate settings after setup.

Reusing a Hub database? [Check title sync before starting](https://github.com/Javis603/token-monitor/blob/main/docs/headless-agent.md#switching-from-a-git-checkout). Starting with sync off removes stored titles.

```sh
npm install -g token-monitor-cli
tm setup
```

For one machine, choose **Agent + Hub** and keep the Hub local. Save, then run `tm` to open the dashboard.

The first Agent scan downloads `tm-engine` anonymously from GitHub Container Registry (ghcr.io). The CLI checks the Ed25519 signature, engine revision and SHA-256 digests before caching the executable in the Token Monitor data directory. No Rust toolchain or GitHub login is required. Subsequent scans can use the verified cache offline. Installation, Hub commands and `tm doctor` never download the engine.

Supported Agent targets are macOS and Windows on x64 and arm64, and Linux on x64 and arm64 with glibc or musl. To use your own trusted executable, set `TM_ENGINE_BIN` to its absolute path. This bypasses the signed cache. Use an executable that accepts the configured clients and the workspace grouping when Projects is enabled. An override without `--window` uses serial period scans.

![Agent dashboard showing a 30-day token trend, top tools and models, recent sessions and remaining limits](https://raw.githubusercontent.com/Javis603/token-monitor/main/.github/assets/cli-agent.png)

## Choose a mode

| Mode | Where to run it | What it does |
| --- | --- | --- |
| **Agent + Hub** | Your main computer | Tracks this machine and receives reports from others. |
| **Agent** | Each additional machine | Scans local usage and sends it to your Hub. |
| **Hub** | A dedicated server | Receives reports without scanning the server. |

For multiple machines, enable network access on one Hub and set a shared secret. Use a trusted private network or HTTPS proxy. On each additional machine, choose **Agent** in `tm setup`, enter the Hub URL, secret and a unique device ID, then run `tm`.

![Hub dashboard ranking nine devices by token usage, with last sync times and activity](https://raw.githubusercontent.com/Javis603/token-monitor/main/.github/assets/cli-hub.png)

*Both dashboards show sample data.*

## Commands

| Command | Action |
| --- | --- |
| `tm` | Start the saved role or open setup if the role is unclear. |
| `tm setup` | Choose a role and configure it. |
| `tm settings` | Edit the current role, then save and restart to apply changes. |
| `tm agent` / `tm hub` | Override the role for one run. |
| `tm doctor` | Check local tools and Hub access without uploading. |
| `tm preview` | Scan locally and print usage as JSON without uploading. |
| `tm once` | Upload once to the standalone Agent’s configured Hub. |
| `tm run` / `tm hub --plain` | Run a standalone Agent or Hub with plain service logs. |
| `tm update --check` / `tm update` | Check for or install a newer release. |
| `tm --help` / `tm --version` | Show help or the installed version. |

If another tool uses `tm`, use `token-monitor-cli` instead.

**Agent + Hub** starts with `tm`. The commands `tm doctor`, `tm preview`, `tm once` and `tm run` use standalone Agent settings and never start the local Hub.

## Dashboard shortcuts

| Key | Action |
| --- | --- |
| `Tab` | Switch between Hub and This device in Agent + Hub. |
| `←` / `→` | Cycle through Today, Month and Total. |
| `↑` / `↓` | Select a device on the Hub. |
| `b` / `c` | Toggle panel borders or switch between filled and line charts. |
| `q` | Quit and restore the terminal. In combined mode this stops both services. |

Costs are estimates at API rates. `+ ?` marks tokens excluded because their price is unknown.

## Settings and privacy

Use `tm settings` to choose tools, control collection or change Hub settings. **Session titles are private by default.** Sharing requires permission from the Hub and consent from each Agent. In combined mode, `TOKEN_MONITOR_SYNC_SESSION_TITLES` overrides both choices.

Standalone consent applies to one Hub URL and device ID. Saving a change to either resets consent. A temporary override suspends saved consent for that run.

**Changing the device ID, even temporarily, can delete previously shared titles from the original Hub.** Switching back does not restore them. [Title cleanup guide](https://github.com/Javis603/token-monitor/blob/main/docs/headless-agent.md#title-sync-state-and-migration)

### Configuration and storage

Flags take priority over environment variables, then saved settings. The npm CLI ignores the working directory’s `.env`. Protect `cli-config.json` (role and Hub) and `agent-config.json` (standalone Agent). Both can contain plain-text secrets.

| Platform | Default data directory |
| --- | --- |
| macOS | `~/Library/Application Support/Token Monitor` |
| Windows | `%APPDATA%\Token Monitor` |
| Linux | `$XDG_CONFIG_HOME/Token Monitor` or `~/.config/Token Monitor` |

The Hub stores its database in `hub/devices.sqlite` under this directory. Set `TOKEN_MONITOR_SHARED_DIR` to override the data directory.

## Updates

Stop the Agent and Hub, back up your Hub database, then run `tm update`. Restart the processes you stopped, using your service manager for background services.

Keep data outside the global package directory, which npm may replace. The default data directory is separate.

Set `TOKEN_MONITOR_UPDATE_CHECK=0` to disable dashboard update checks.

[GitHub](https://github.com/Javis603/token-monitor) · [Headless setup and environment variables](https://github.com/Javis603/token-monitor/blob/main/docs/headless-agent.md) · [Report an issue](https://github.com/Javis603/token-monitor/issues)
