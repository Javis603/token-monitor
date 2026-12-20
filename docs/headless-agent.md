<p align="right">
   <strong>EN</strong> | <a href="./headless-agent.zh-CN.md">简</a> | <a href="./headless-agent.zh-TW.md">繁</a>
</p>

# Headless agent

The headless agent runs the collector independently of the desktop app. It scans the AI tools on its own machine and posts the usage summary to a hub, so the machine shows up as one more device in every connected widget.

From a checkout, run `npm run tm` to choose or start a role. Use `npm run tm -- setup` to change roles and `npm run tm -- settings` to edit the saved role. The checkout reads its `.env` and defaults to `data/devices.sqlite` for the Hub. The dedicated `npm run hub` command starts the Hub with the same saved Hub preferences and opens the dashboard in an interactive terminal. Use `npm run hub -- --plain` for logs. Redirected output stays plain.

Install the CLI with `npm install -g token-monitor-cli`. Without a saved role, `tm` and `npm run tm` recognize an Agent profile or Hub URL as an Agent and a Hub host, port, data path or nonempty default database as a Hub. Both or neither prompt for a choice in a terminal. A secret alone is insufficient. In the source examples below, replace `npm run agent --` or `npm run --silent agent --` with `tm`. The installed command ignores the working directory’s `.env`.

Use `tm setup` to choose Agent, Hub or Agent + Hub. Then `tm` starts the saved role. In combined mode the Agent syncs to the local Hub. Press Tab to switch dashboards or q to stop both.

Use `tm settings` to edit the current role and choose **Save changes**. Restart to apply. Advanced options include file watching, limits, usage history, project statistics, session archives, WSL scanning on Windows and the Hub database path. Session title sync requires both Hub permission and device consent. Both default to off. In combined mode `TOKEN_MONITOR_SYNC_SESSION_TITLES` overrides both switches.

For a global npm installation, use `tm update --check` to check the registry and `tm update` to upgrade both the Agent and Hub. Stop the processes before updating and restart them afterwards. Set `TOKEN_MONITOR_UPDATE_CHECK=0` to disable the automatic dashboard check.

### Switching from a Git checkout

You can keep using `npm run tm`, `npm run agent` and `npm run hub` with the checkout’s `.env`. Installing the npm CLI does not move your data.

- **Agent** · Stop the old Agent first. Use the same OS user, data directory and device ID to keep your local state and Hub record. If you set `TOKEN_MONITOR_SHARED_DIR`, keep the same absolute path. Pass your environment variables to the new process or run `tm setup`.
- **Hub or Agent + Hub** · Stop the old server and back up its data file. **Check title sync before the first start.** Starting the Hub with title sync off removes stored session titles. The installed CLI does not load the checkout’s `.env`. If title sync was enabled there, keep it enabled during setup or set `TOKEN_MONITOR_SYNC_SESSION_TITLES=1` for the standalone Hub before its first start. In **Agent + Hub**, the environment variable `TOKEN_MONITOR_SYNC_SESSION_TITLES` overrides both the Hub and local Agent choices. Leave it unset if they differ.

#### Reuse the Hub data file

Run `tm setup` and select **Hub** for a standalone server or **Agent + Hub** if this machine also collects usage. In combined mode, keep the local device ID and the local Agent’s title-sharing choice. At **Allow devices to sync session titles?**, match the old Hub’s setting.

Before starting `tm`, check the port and access settings under **Hub connection** in `tm settings`. **This machine only** saves `127.0.0.1` and makes the shared secret optional. **Other devices** saves `0.0.0.0` and requires a shared secret. Remote Agents need the original shared secret.

`TOKEN_MONITOR_HOST` overrides the saved address. With a shared secret, `TOKEN_MONITOR_HOST=0.0.0.0` makes the Hub listen on all IPv4 interfaces even if you selected **This machine only**. [Check for overrides before using SSH](#connect-a-desktop-widget-over-ssh).

- **Specific network address** · For a standalone Hub bound to one network interface, set `TOKEN_MONITOR_HOST` to the original address on every start. **Agent + Hub** requires a loopback or wildcard address.
- **Local Hub with a shared secret** · Choose **This machine only**, then enter the original secret after the port prompt. The secret is saved in plain text in `cli-config.json`. If a secret is already saved, the menu defaults to **Keep saved secret** and offers **Replace saved secret** and **Remove saved secret**. To supply `TOKEN_MONITOR_SECRET` on every start instead, skip the optional prompt or select **Remove saved secret**.
- **SQLite** · In `tm settings`, set **Hub database** to the absolute path of the original `.sqlite` file. Save before starting `tm`.
- **Legacy JSON** · **Hub database** only accepts SQLite paths. Set `TOKEN_MONITOR_DATA_FILE` to the absolute path of the original `.json` file on every start.

For a standalone Hub service, set `TOKEN_MONITOR_DATA_FILE`, `TOKEN_MONITOR_HOST`, `TOKEN_MONITOR_PORT`, `TOKEN_MONITOR_SECRET` and `TOKEN_MONITOR_SYNC_SESSION_TITLES` in the service environment. For a one-off standalone Hub, `tm hub --dataFile "/absolute/path/to/checkout/data/devices.sqlite"` overrides the data path only for that run. Keep the same network and title settings in effect.

## When to use it

- Servers, SSH hosts, and other machines where you use AI tools but don't run the desktop widget.
- Inside WSL, for SQLite-backed tools the Windows widget cannot read reliably. Follow the [WSL SQLite setup](wsl-sqlite-setup.md), which adds WSL-specific steps on top of this guide.

A machine that already runs the widget does not need the agent: the widget contributes its own usage once multi-device sync is on. iCloud Drive sync is widget-only and does not accept agents.

Run **one collector at a time** per user environment. Quit the desktop app before running the agent and stop any agent service or scheduled jobs before opening the app. This includes `once`, `preview` and `--dry-run`, which all start a scan. You can still run `setup`, `doctor` and a standalone Hub. Switching collectors keeps the archives if you use the same data directory. Stop older versions before upgrading both components. Older releases cannot enforce this rule.

### Connect a desktop widget over SSH

Use this manual tunnel only on a trusted desktop and server. The widget uploads desktop usage and cannot verify which process owns either loopback port. [`ExitOnForwardFailure`](https://man.openbsd.org/ssh_config#ExitOnForwardFailure) checks tunnel setup. SSH can stay connected after the Hub stops. If SSH disconnects or the Hub stops, another process listening on the freed port could receive the secret and usage data before you stop the clients.

If you run T3 Code or another AI tool on a remote server, stop any standalone Agent and run `tm setup` there as the user who runs the tool. Choose **Agent + Hub** → **This machine only**, keep port `17321` and set a secret when prompted.

The first combined setup starts with the standalone Agent's saved tools and collection settings. Choose separately whether the Hub accepts session titles and whether the local Agent shares them. Later runs of setup use the saved combined settings.

To use the saved settings, unset `TOKEN_MONITOR_HOST`, `TOKEN_MONITOR_PORT`, `TOKEN_MONITOR_SECRET` and `TOKEN_MONITOR_SYNC_SESSION_TITLES` in the server's launch environment and the checkout's `.env`. An empty `TOKEN_MONITOR_SECRET` disables authentication. Setting `TOKEN_MONITOR_SYNC_SESSION_TITLES=1` enables both title-sharing options even if you turned them off in setup.

Start `tm`, confirm the Hub dashboard shows `127.0.0.1:17321` and [verify authentication](#verify-hub-authentication) on the server before opening the tunnel.

On the desktop, replace `dev-host` with your SSH destination and keep this command running:

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:17322:127.0.0.1:17321 dev-host
```

Once SSH has opened the local port, open **Settings → Multi-device Sync → Connect to a hub** in the widget. If another Hub is already configured, choose **Add Hub…** from the Hub menu. Enter `http://127.0.0.1:17322` in **Hub URL**, enter the same secret in **Secret**, then select **Save** to apply the connection.

#### Pausing and resuming the tunnel

Before stopping SSH or restarting the Hub, choose **Quit Token Monitor** on each connected desktop and stop any Agents using the tunnel. Closing the window on macOS leaves sync running. Close the forwards before stopping the Hub.

If either end goes down unexpectedly, stop the clients and forwards immediately. If the secret may have leaked, [rotate it](#rotating-the-hub-secret). On every start, verify the Hub on the server, reopen SSH and confirm it bound the desktop port, then start the clients.

#### Verify Hub authentication

Confirm the intended Hub is listening before sending a secret. From the Hub machine (or at the deployed Worker HTTPS URL), request `GET /api/sync/content`. Expect `401` without credentials and `200` with the current secret in an [authentication header](API.md#authentication). After rotation, also expect `401` with the old secret if available. If a check fails, keep clients disconnected, take the affected Hub offline and correct the active configuration. Combined Agent uploads alone cannot confirm rotation because they use the Hub's effective secret.

## Requirements

- Node.js 22.22.0 or later and npm. Only source installs require Git.
- A running hub the agent can reach: the in-widget hub, a Node hub, or a Cloudflare Worker (see [Multi-device sync](../README.md#multi-device-sync)), with its URL and shared secret.

## Install from source

```bash
node --version   # must report v22.22.0 or newer
git clone https://github.com/Javis603/token-monitor.git
cd token-monitor
npm ci
```

`npm ci` installs the upstream tokscale package. The first collection (including `preview` or `--dry-run`) replaces its binary with the pinned build for this platform and verifies the checksum; later runs skip the download. Platforms without a pinned build keep the npm binary.

## Configure

Run `npm run agent -- setup` to enter the Hub URL, shared secret and unique device ID, then choose the default tools or select individual tools. Setup checks Hub access before saving. On a first interactive launch without a configured Hub, `npm run agent` opens setup and exits after saving. Start it again to sync.

The wizard stores the secret **in plain text** with the settings in `agent-config.json` in the agent state directory (Unix mode `0600`). Keep it private. Run setup again to edit it. Changing the Hub URL does not carry the saved secret to the new destination.

After setup, run `npm run agent` in a terminal to collect and sync. The inline display shows the leading tools and recent activity. With enough space, the overview shows token composition, the top three tools and models, and recent timestamped sessions without titles or paths. Messages and active time come from history and show a dash when unavailable. Press `1` / `2` / `3` or ← / → for Today, Month and Total. Activity reflects the latest scans and uploads across all views. Costs are estimated at API rates. A trailing `+ ?` indicates a subtotal that excludes tokens without known prices. Press `q` or Ctrl+C to stop the agent. For plain logs, use `npm run agent -- run`. Redirected output and CI also use plain logs.

- `npm run agent -- doctor` checks local sources, the installed scanner and Hub access without uploading or downloading the pinned scanner.
- `npm run --silent agent -- preview` prints a single JSON snapshot without uploading.
- `npm run agent -- run` always runs without prompts. `npm run agent -- once` uploads once. Use `npm run agent -- --help` to list commands.

For automation you can skip setup and set environment variables or copy `.env.example` to `.env` in the checkout root. These values override saved settings.

```env
TOKEN_MONITOR_HUB_URL=https://token-monitor-hub.<your-subdomain>.workers.dev   # or http://<hub-ip>:17321
TOKEN_MONITOR_SECRET=YOUR_SHARED_SECRET
TOKEN_MONITOR_DEVICE_ID=build-server
```

- `TOKEN_MONITOR_DEVICE_ID` defaults to the hostname. It must be unique across your devices: the hub treats a matching ID as the same device, so the latest post replaces the other one.
- `TOKEN_MONITOR_CLIENTS` lists the tools to collect (comma-separated). `.env.example` already lists the default set; remove the ones you don't want.
- Provider credentials for account limits, proxy settings, and every other option are documented in [`.env.example`](../.env.example) and [configuration.md](configuration.md#headless-agent--hub-env). A CLI flag overrides the env var, which overrides the built-in default.

The agent reads `.env` from the checkout root, wherever it is started from.

### Timezone

Usage periods and daily graphs follow the agent process's system timezone. On a UTC server, set `TZ=Asia/Shanghai` (or another IANA timezone) in the agent service environment before starting it if you want that device to use a different calendar. The collector passes that timezone to its scanner even when Tokscale previously saved a different timezone. Each device retains its own day boundary; other devices are not rebucketed to the viewer's timezone.

Restart the agent after changing `TZ` in its service environment. If `TZ` is unset, also restart it after changing the OS timezone: Node can cache the previous timezone and day boundary. Once the agent observes a new timezone, it performs a full rescan. Daily history is kept separately for each timezone. Previously saved daily history is preserved as recorded and is not automatically repaired.

### Rotating the Hub secret

**Suspected exposure.** [Pause tunneled clients](#pausing-and-resuming-the-tunnel) and replace the secret at the Hub immediately. Skip title cleanup and never restore a potentially compromised secret.

**Planned rotation.** Note each widget's choices under **Settings → Multi-device Sync → Additional sync**. While the old secret works, turn off **Session titles** on widgets sharing titles and wait for removal. Use **Retry title removal** if needed. [Complete title cleanup](#title-sync-state-and-migration) on standalone Agents, then [pause tunneled clients](#pausing-and-resuming-the-tunnel). For **Agent + Hub**, finish the local Agent's cleanup too, keeping the forwards closed.

**Replace the secret at the Hub** using the instructions for your deployment.

- **CLI Hub or Agent + Hub** · Stop the Hub and remove any `--secret` override from its launch command. Check the shell or service environment and, for a checkout, its `.env`. An empty `TOKEN_MONITOR_SECRET` disables authentication. Restart only after updating the secret for your configuration.
  - **Environment only** · Set `TOKEN_MONITOR_SECRET` to the new nonempty secret on every start. Update all definitions, including any service override of `.env`. A profile without a saved secret has no fallback.
  - **Saved secret** · Enter the new secret under **Hub connection** in `tm settings` and select **Save changes**. For **This machine only**, choose **Replace saved secret** to enter the new value. Only then unset `TOKEN_MONITOR_SECRET` to use the saved secret or update it to match.
- **Cloudflare Worker** · In the [deployed Worker's project](../worker/README.md#deploy), run `npx wrangler secret put TOKEN_MONITOR_SECRET` and enter the new secret at the prompt. Target the same account and environment as the deployment (add `--env <name>` for a named environment). Confirm the [new version serves all traffic](https://developers.cloudflare.com/workers/configuration/secrets/#secrets-on-deployed-workers). Changing Agent settings alone leaves the Worker's secret unchanged.
- **Widget Hub** · On the hosting device, open **Settings → Multi-device Sync** and select **Regenerate** beside **Shared Secret**.

**Resuming combined Agent title sharing is optional.** Cleanup leaves **Share session titles** off. To resume after successful cleanup, keep forwards closed, stop `tm` and open `tm settings`. Enable **Allow title sync** for the Hub and **Share session titles** for the local Agent. Select **Save changes** and restart `tm` with `TOKEN_MONITOR_SYNC_SESSION_TITLES` unset.

**Reconnect clients.** [Verify authentication](#verify-hub-authentication) directly at the Hub or Worker URL with the new secret. Keep tunneled Agents and widgets stopped while you [reopen the SSH forward](#connect-a-desktop-widget-over-ssh). Check that SSH is listening on the expected local port before editing the connection. The Agent's settings editor checks Hub access before it can save.

**Standalone Agents** · Stop each Agent and remove any `--secret` override from its launch command. Check the destination before entering a secret. The Agent looks for a URL in `--hub`, then `--hubUrl`, then `TOKEN_MONITOR_HUB_URL` before using the saved URL. Check the service or shell environment and the checkout's `.env`. Process variables take precedence over `.env`.

- **Saved connection** · Remove URL overrides or match them to the saved URL, including its path. The Agent withholds the saved secret for a different URL. In `tm settings`, open **Hub connection**, confirm the URL, enter the new secret and select **Save changes**. Unset `TOKEN_MONITOR_SECRET` wherever defined or update it to match.
- **Environment only or intentional URL override** · Set `TOKEN_MONITOR_SECRET` to the new secret for the verified destination wherever this Agent gets it. Leave any saved connection to a different Hub unchanged.

Run `tm doctor` with the Agent's launch environment and any retained URL flag. Confirm the reported Hub URL and access before restarting the Agent.

**Widgets** · Under **Settings → Multi-device Sync**, select the affected Hub, choose **Change connection**, check **Hub URL**, update **Secret** and select **Save**. Wait for the editor to close and the widget to reconnect. If saving fails, retry before changing sync options.

Changing the secret clears optional sync choices. Under **Additional sync**, re-enable only the choices you still want. For **Model aliases and grouping** and **Custom pricing**, choose which settings to use if prompted. For **Session titles**, wait for cleanup to finish and confirm with **Enable title sync**.

**If cleanup is pending after rotation.** The Agent retries cleanup with the old secret. Usage can sync with the new secret, but title sharing stays blocked for the same Hub URL and device ID. Updating clients alone cannot clear the pending request.

If the Hub supports restoring a known secret and you still trust the old one, pause tunneled clients before temporarily restoring it. Verify the Hub, finish cleanup with title sharing off, then repeat rotation and verification. If the old secret is lost, suspect or cannot be restored, keep the new secret and leave title sharing off.

### Title-sync state and migration

Title sync is off by default and needs opt-in on both the Hub and agent. For the agent, use `TOKEN_MONITOR_SYNC_SESSION_TITLES=1` or `--sync-session-titles`. The widget's title-display setting is independent. See the [title-sync API](API.md#put-apisynctitlesdeviceid) for protocol and legacy-agent cleanup details.

**Agent + Hub** · [Pause tunneled clients](#pausing-and-resuming-the-tunnel) before stopping the combined process. In `tm settings` (Git checkout: `npm run tm -- settings`), turn off **Share session titles** for the local Agent. To preserve other devices’ titles, make sure **Allow title sync** is on for the Hub, even if an environment variable previously enabled it. Select **Save changes** before removing the override.

Unset `TOKEN_MONITOR_SYNC_SESSION_TITLES` in the launch environment, including the service configuration or checkout’s `.env`. Restart the saved combined role with `tm` (Git checkout: `npm run tm`) using the original device ID, Hub connection and state directory. Keep the state until the Hub confirms revocation. If you see pending cleanup or state warnings, leave the process running to retry and resolve any connection or storage errors.

**Standalone Agent only.** Before deleting or moving the agent's state directory (`TOKEN_MONITOR_SHARED_DIR`, if set), stop the agent/service and run `tm once --sync-session-titles=false` (Git checkout: `npm run agent:once -- --sync-session-titles=false`) with the original Hub URL, credentials, Device ID and state directory. Keep the state until revocation is confirmed; pending cleanup or state warnings mean it must be retained. This command still collects and uploads usage without titles after cleanup.

To avoid another usage upload, delete the old device on the old Hub instead. Keep the original agent stopped so it cannot recreate the device. Revocation does not remove exported copies or backups. Deleting the device also removes its usage record.

## Verify

**Agent + Hub** · Start the saved role with `tm` (`npm run tm` in a checkout). Check that the local device appears on the Hub dashboard. Skip the standalone examples below.

**Standalone Agent** · `tm preview`, `tm once` and `tm run` use the standalone Agent settings. They do not start the local Hub or use the combined role’s port and secret. Check the destination with `tm doctor` before uploading.

Print the summary the agent would send, without posting it to the hub:

```bash
tm preview
# Git checkout
# npm run agent:once -- --dry-run
```

Then post one real snapshot and check that the device appears in a connected widget:

```bash
tm once
# Git checkout
# npm run agent:once
```

## Run continuously

For **Agent + Hub**, use `tm` (`npm run tm` in a checkout) in both terminals and service managers. For a **standalone Agent**, use the following command.

```bash
tm run
# Git checkout
# npm run agent -- run
```

The long-running agent watches tool data and posts updates within seconds, with a periodic rescan as a fallback. Stop it with Ctrl-C.

To keep it running unattended, start it from your platform's service manager, such as a systemd user service, a launchd agent, or Task Scheduler. Whichever you use:

- Run the service as the user whose tool data the Agent reads. For a Git checkout, set the working directory to the checkout root.
- Include the directories containing `node` and either `tm` (global install) or `npm` (checkout) in the service’s `PATH`. On macOS and Linux, use `command -v node && command -v tm` to locate the installed commands. Check these paths after upgrading Node with a version manager such as nvm.
- Restart it whenever it exits. The agent exits with status 0 on SIGTERM and SIGHUP, so a restart-on-failure policy such as systemd's `Restart=on-failure` leaves it stopped; use `Restart=always` or your manager's equivalent.

On a Windows desktop, the widget is usually the better choice.

For a standalone Agent without a long-running process, run `tm once` (Git checkout: `npm run agent:once`) from a scheduler such as cron instead. Each run does a full scan, so updates arrive only as often as the schedule fires.

## Update a Git checkout

Stop the agent or its service first: `npm ci` replaces `node_modules`, including the tokscale binary the agent runs.

```bash
cd ~/token-monitor
git pull
npm ci
```

Then start it again. The next start fetches the pinned tokscale build if it changed.

## Uninstall

Before removing the state directory, complete [title-sync cleanup](#title-sync-state-and-migration) if this agent has ever shared titles. Deleting the local journal alone does not revoke titles on old Hubs.

Stop and remove the service. Back up the Hub database and any other data you need before removing a checkout or state directory. Uninstall the global CLI with `npm uninstall -g token-monitor-cli` or remove the checkout. Keep the state directory if the widget or Hub still uses it. The default npm Hub database is in `hub/devices.sqlite` inside this directory. State directory locations: `$XDG_CONFIG_HOME/Token Monitor/` (default `~/.config/Token Monitor/`) on Linux, `~/Library/Application Support/Token Monitor/` on macOS, `%APPDATA%\Token Monitor\` on Windows (or `TOKEN_MONITOR_SHARED_DIR` if you set it). Keep the Tokscale directory. The widget and Tokscale CLI may still use its custom pricing and settings. To remove the device from the dashboard, delete it from a connected widget's device list.

## Troubleshooting

- **The device never appears:** check `TOKEN_MONITOR_HUB_URL` and `TOKEN_MONITOR_SECRET`, and that the hub port is reachable from this machine (firewall, LAN, or VPN). A startup warning about `TOKEN_MONITOR_SECRET` means the agent is posting without a secret.
- **`No such built-in module: node:sqlite`:** Node is older than the required version. Upgrade it, then open a new terminal so `node --version` reports the new version.
- **Requests go through a proxy:** add the hub host to `NO_PROXY` and `no_proxy`, or unset the proxy variables for the agent.
- **Two devices replace each other:** give each machine its own `TOKEN_MONITOR_DEVICE_ID`.
- **Totals are doubled:** two collectors are reading the same tool data, for example the Windows widget's WSL scan and an agent inside WSL. Narrow `TOKEN_MONITOR_CLIENTS` on one of them; the hub adds device totals and does not deduplicate sessions across devices.
- **A tool reports no usage:** run `tm preview` (Git checkout: `npm run agent:once -- --dry-run`) and check whether the tool appears in the summary; if not, make sure it is listed in `TOKEN_MONITOR_CLIENTS` (or that the variable is unset) and that its data lives under this user's home directory.
