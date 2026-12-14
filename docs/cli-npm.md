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

Install [Node.js](https://nodejs.org/en/download) 22.22.0 or later, then run:

```sh
npm install -g token-monitor-cli
tm
```

**Using one machine?** Choose **Agent + Hub** and keep the Hub local. Setup saves your choices and exits. Run `tm` again to open the dashboard, then press **Tab** to switch between your device and the Hub.

Quit the Token Monitor desktop widget before starting a local Agent. The first scan may download a pinned Tokscale build from GitHub Releases. The CLI verifies its SHA-256 and caches it locally.

![Agent dashboard showing a 30-day token trend, top tools and models, recent sessions and remaining limits](https://raw.githubusercontent.com/Javis603/token-monitor/main/.github/assets/cli-agent.png)

## Choose a mode

| Mode | Where to run it | What it does |
| --- | --- | --- |
| **Agent + Hub** | Your main computer | Tracks this machine and receives reports from others. |
| **Agent** | Each additional machine | Scans local usage and sends it to your Hub. |
| **Hub** | A dedicated server | Receives reports without scanning the server. |

For multiple machines, run one Hub, enable network access and set a shared secret. On each additional machine, run `tm setup`, choose **Agent**, then enter the Hub URL, the same secret and a unique device ID. Save and run `tm` to start the Agent. Use a trusted private network or an HTTPS proxy. Without a secret, the Hub listens only on localhost.

![Hub dashboard ranking six devices by token usage, with last sync times and activity](https://raw.githubusercontent.com/Javis603/token-monitor/main/.github/assets/cli-hub.png)

*Both previews use sample data.* The Hub ranks devices by tokens for the selected period. The dots show how recently each device reported. A half circle marks a stale report, and an empty circle marks one at least a day old.

## Commands

| Command | Action |
| --- | --- |
| `tm` | Start the saved role or open setup if the role is unclear. |
| `tm setup` | Choose a role and configure it. |
| `tm settings` | Edit the current role, then save and restart to apply changes. |
| `tm agent` / `tm hub` | Override the role for one run. |
| `tm doctor` | Check local tools and Hub access without uploading. |
| `tm preview` | Scan locally and print usage as JSON without uploading. |
| `tm once` | Collect and upload once. |
| `tm run` / `tm hub --plain` | Run the Agent or Hub with plain service logs. |
| `tm update --check` / `tm update` | Check for or install a newer release. |
| `tm --help` / `tm --version` | Show help or the installed version. |

If another tool uses `tm`, use `token-monitor-cli` instead. `tm version` and `tm -v` also print the version.

## Dashboard shortcuts

| Key | Action |
| --- | --- |
| `Tab` | Switch between Hub and This device in Agent + Hub. |
| `←` / `→` | Cycle through Today, Month and Total. |
| `↑` / `↓` | Select a device on the Hub. |
| `b` / `c` | Toggle panel borders or switch between filled and line charts. |
| `q` | Quit and restore the terminal. In combined mode this stops both services. |

Widen or enlarge the terminal to see more detail. History shows daily totals for Today and Month, and monthly totals for Total. Quota timers count down to reset. Costs are estimates at API rates. A trailing `+ ?` means some tokens have no known price and are excluded from the estimate.

## Settings and privacy

**Session titles are private by default.** The Hub must allow title sync and each Agent must opt in. Agent + Hub sends local usage over loopback and keeps its sharing choice separate from the standalone Agent. An explicit `TOKEN_MONITOR_SYNC_SESSION_TITLES` overrides both choices in combined mode.

The standalone Agent remembers your sharing choice for a specific Hub URL and device ID. Changing either in `tm setup` or `tm settings` resets that choice. If a flag or environment variable temporarily changes either value, saved consent is ignored for that run. It applies again when both original values return.

**Even a temporary device ID change can remove stored titles.** If title sharing was active, the Agent asks the original Hub to stop sharing for the old device ID. When the Hub processes that request, it removes the titles stored for that device. Switching back to the original ID does not restore them.

Use `tm settings` to manage tracked tools, file watching, limits, history, project statistics, session archives and WSL scanning on Windows. The Hub has its own connection settings. In combined mode, `tm doctor` and `tm once` still use the separate Agent settings.

### Configuration and storage

Flags take priority over environment variables, then saved settings. The npm CLI ignores the working directory’s `.env`. Protect `cli-config.json` (role and Hub) and `agent-config.json` (standalone Agent). Both can contain plain-text secrets.

| Platform | Default data directory |
| --- | --- |
| macOS | `~/Library/Application Support/Token Monitor` |
| Windows | `%APPDATA%\Token Monitor` |
| Linux | `$XDG_CONFIG_HOME/Token Monitor` or `~/.config/Token Monitor` |

The Hub stores its database in `hub/devices.sqlite` under this directory. Set `TOKEN_MONITOR_SHARED_DIR` to override the data directory.

Without a saved role, `tm` recognizes an Agent by its saved profile or Hub URL, and a Hub by its host, port, data file or nonempty default database. A secret alone cannot identify the role. If both or neither match, an interactive terminal asks you to choose. For unattended use, specify the role explicitly.

## Switching from a Git checkout

You can keep using `npm run tm`, `npm run agent` and `npm run hub` with the checkout’s `.env`. Installing the npm CLI does not move your data.

- **Agent** · Stop the old Agent first. Use the same OS user, data directory and device ID to keep your local state and Hub record. If you set `TOKEN_MONITOR_SHARED_DIR`, keep the same absolute path. Pass your environment variables to the new process or run `tm setup`.
- **Hub or Agent + Hub** · Stop the old server and back up its data file. **Check title sync before the first start.** Starting the Hub with title sync off removes stored session titles. The installed CLI does not load the checkout’s `.env`. If title sync was enabled there, keep it enabled during setup or set `TOKEN_MONITOR_SYNC_SESSION_TITLES=1` for the standalone Hub before its first start. In **Agent + Hub**, the environment variable `TOKEN_MONITOR_SYNC_SESSION_TITLES` overrides both the Hub and local Agent choices. Leave it unset if they differ.

### Reuse the Hub data file

Run `tm setup` and select **Hub** for a standalone server or **Agent + Hub** if this machine also collects usage. In combined mode, keep the local device ID and the local Agent’s title-sharing choice. At **Allow devices to sync session titles?**, match the old Hub’s setting.

Before starting `tm`, check the port and access settings under **Hub connection** in `tm settings`. Setup offers **This machine only** (`127.0.0.1`) or **Other devices** (all IPv4 interfaces). Remote Agents need the original shared secret.

- **Specific network address** · For a standalone Hub bound to one network interface, set `TOKEN_MONITOR_HOST` to the original address on every start. **Agent + Hub** requires a loopback or wildcard address.
- **Local Hub with a shared secret** · **This machine only** saves an empty secret. To keep authentication on loopback, supply the original `TOKEN_MONITOR_SECRET` on every start.
- **SQLite** · In `tm settings`, set **Hub database** to the absolute path of the original `.sqlite` file. Save before starting `tm`.
- **Legacy JSON** · **Hub database** only accepts SQLite paths. Set `TOKEN_MONITOR_DATA_FILE` to the absolute path of the original `.json` file on every start.

For a standalone Hub service, set `TOKEN_MONITOR_DATA_FILE`, `TOKEN_MONITOR_HOST`, `TOKEN_MONITOR_PORT`, `TOKEN_MONITOR_SECRET` and `TOKEN_MONITOR_SYNC_SESSION_TITLES` in the service environment. For a one-off standalone Hub, `tm hub --dataFile "/absolute/path/to/checkout/data/devices.sqlite"` overrides the data path only for that run. Keep the same network and title settings in effect.

## Updates

For a global npm installation, stop the Agent and Hub, run `tm update`, then restart. Updates use npm’s `latest` tag and keep your settings and databases. For unpublished local builds, install the newer tarball instead.

Interactive dashboards check for updates 15 seconds after launch, then every two hours while current or hourly when an update is available. Set `TOKEN_MONITOR_UPDATE_CHECK=0` or `NO_UPDATE_NOTIFIER=1` to disable checks. Plain logs, non-interactive runs and one-shot commands skip automatic checks.

[GitHub](https://github.com/Javis603/token-monitor) · [Headless setup and environment variables](https://github.com/Javis603/token-monitor/blob/main/docs/headless-agent.md) · [Report an issue](https://github.com/Javis603/token-monitor/issues)
