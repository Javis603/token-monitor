<p align="right">
   <strong>EN</strong> | <a href="./headless-agent.zh-CN.md">简</a> | <a href="./headless-agent.zh-TW.md">繁</a>
</p>

# Headless agent

The headless agent runs the collector independently of the desktop app. It scans the AI tools on its own machine and posts the usage summary to a hub, so the machine shows up as one more device in every connected widget.

Install the CLI with `npm install -g token-monitor-cli`. Run `tm setup` to choose **Agent**, **Hub**, or **Agent + Hub**, then run `tm` to start the saved role. In combined mode, the Agent reports to its local Hub. Press Tab to switch dashboards or q to stop both.

Use `tm settings` and select **Save changes**, then restart. See the [CLI reference](cli-npm.md) for role selection, commands and updates. Keep `cli-config.json` private. It stores the Hub secret in plain text.

From a checkout, use `npm run tm`, `npm run tm -- setup`, or `npm run tm -- settings`. The checkout reads its root `.env` and defaults to `data/devices.sqlite` for the Hub. The installed CLI ignores the working directory’s `.env`. To start only the Hub from a checkout, use `npm run hub` (add `-- --plain` for plain logs).

### Switching from a Git checkout

Stop the old processes. For an Agent, keep the OS user, Hub URL, device ID and state directory (including any custom `TOKEN_MONITOR_SHARED_DIR`). Pass the old environment settings to the installed CLI or configure it with `tm setup`.

#### Reuse the Hub data file

Back up the database and match the old Hub’s title-sync setting before the first start. Starting with title sync off removes stored titles. In **Agent + Hub**, keep the local Agent’s title-sharing choice separately. Leave `TOKEN_MONITOR_SYNC_SESSION_TITLES` unset if the two choices differ.

After choosing **Hub** or **Agent + Hub** in `tm setup`, open `tm settings` and set **Hub database** to the original absolute SQLite path and save. For legacy JSON, set `TOKEN_MONITOR_DATA_FILE` to the absolute path of the original `.json` file in the launch environment. For a one-off standalone Hub, use `tm hub --dataFile "/absolute/path/to/devices.sqlite"`.

Keep the original port, bind address and secret, including any [launch overrides](configuration.md#headless-agent--hub-env). **This machine only** binds to `127.0.0.1` and makes the secret optional. Editing the port keeps the saved secret by default. **Other devices** binds to all IPv4 interfaces and requires a secret. For a standalone Hub bound to a specific interface, keep its `TOKEN_MONITOR_HOST` setting.

## When to use it

- Servers, SSH hosts, and other machines where you use AI tools but don't run the desktop widget.
- Inside WSL, for SQLite-backed tools the Windows widget cannot read reliably. Follow the [WSL SQLite setup](wsl-sqlite-setup.md), which adds WSL-specific steps on top of this guide.

A machine that already runs the widget does not need the agent: the widget contributes its own usage once multi-device sync is on. iCloud Drive sync is widget-only and does not accept agents.

Run **one collector at a time** per user environment. Quit the desktop app before running the agent and stop any agent service or scheduled jobs before opening the app. This includes `once`, `preview` and `--dry-run`, which all start a scan. You can still run `setup`, `doctor` and a standalone Hub. Switching collectors keeps the archives if you use the same data directory. Stop older versions before upgrading both components. Older releases cannot enforce this rule.

### Connect a desktop widget over SSH

If you use AI tools on a remote server, you can collect usage there and connect your desktop widget through a manual SSH tunnel. Use a trusted desktop and server. The widget also uploads desktop usage.

1. On the server, stop any existing collector. As the user who runs the AI tools, run `tm setup`, choose **Agent + Hub** → **This machine only**, use port `17321` and set a shared secret. Choose Hub title permission and local Agent consent separately. Both are off by default. Confirm to save.
2. To use the saved settings, unset `TOKEN_MONITOR_HOST`, `TOKEN_MONITOR_PORT`, `TOKEN_MONITOR_SECRET` and `TOKEN_MONITOR_SYNC_SESSION_TITLES` in the launch environment and the checkout’s `.env`. A host override can expose the Hub on the network, an empty secret disables authentication, and the title override controls both switches. Start `tm`, confirm the Hub is listening only on `127.0.0.1:17321`, and [verify authentication](#verify-hub-authentication) on the server.
3. On the desktop, replace `dev-host` with your SSH destination and keep this command running:

   ```sh
   ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:17322:127.0.0.1:17321 dev-host
   ```

4. Once SSH is listening on the desktop port, open **Settings → Multi-device Sync → Connect to a hub** in the widget. If a Hub is already set up, choose **Add Hub…** from the Hub menu. Enter `http://127.0.0.1:17322` in **Hub URL** and the shared secret in **Secret**, then select **Save**.

#### Pausing and resuming the tunnel

Choose **Quit Token Monitor** and stop any other clients using the tunnel before closing SSH or stopping the Hub. Closing the window on macOS leaves sync running. If SSH or the Hub goes down unexpectedly, stop the clients and close any remaining forward immediately. Another process can take over either freed port and receive the secret and usage data. [Rotate the secret](#rotating-the-hub-secret) if exposure is possible. Verify the Hub and reestablish the forward before resuming sync.

#### Verify Hub authentication

On the server (or at the deployed Worker HTTPS URL), confirm you are contacting the intended Hub. Request `GET /api/sync/content` and expect `401` without credentials and `200` with the current secret in an [authentication header](API.md#authentication). After rotation, test that the old secret returns `401` if you still have it. If verification fails, keep clients disconnected and stop or fix the Hub before retrying. [`ExitOnForwardFailure`](https://man.openbsd.org/ssh_config#ExitOnForwardFailure) checks SSH forward setup only. SSH can stay connected after the Hub stops.

## Requirements

- Node.js 22.22.0 or later and npm. Only source installs require Git.
- A running hub the agent can reach: the in-widget hub, a Node hub, or a Cloudflare Worker (see [Multi-device sync](../README.md#multi-device-sync)), with its URL and, if configured, its shared secret.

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
- Provider credentials for account limits, proxy settings, and every other option are documented in [`.env.example`](../.env.example) and [configuration.md](configuration.md#headless-agent--hub-env). CLI flags take precedence over environment variables, saved settings and built-in defaults, in that order.

The agent reads `.env` from the checkout root, wherever it is started from.

### Timezone

Usage periods and daily graphs follow the agent process's system timezone. On a UTC server, set `TZ=Asia/Shanghai` (or another IANA timezone) in the agent service environment before starting it if you want that device to use a different calendar. The collector passes that timezone to its scanner even when Tokscale previously saved a different timezone. Each device retains its own day boundary; other devices are not rebucketed to the viewer's timezone.

Restart the agent after changing `TZ` in its service environment. If `TZ` is unset, also restart it after changing the OS timezone: Node can cache the previous timezone and day boundary. Once the agent observes a new timezone, it performs a full rescan. Daily history is kept separately for each timezone. Previously saved daily history is preserved as recorded and is not automatically repaired.

### Rotating the Hub secret

If exposure is suspected, [stop tunneled clients](#pausing-and-resuming-the-tunnel) and replace the secret immediately. For planned rotation, turn off **Session titles** in each connected widget’s **Additional sync** settings and wait for removal, [finish Agent title cleanup](#title-sync-state-and-migration) while the old secret still works, then [pause tunneled clients](#pausing-and-resuming-the-tunnel) before stopping the Hub.

- **CLI Hub** · Stop it. In `tm settings`, edit **Hub connection** and select **Save changes**. For **This machine only** with a saved secret, choose **Replace saved secret**. Update or unset any launch override, including `--secret` or `TOKEN_MONITOR_SECRET`. For an environment-only setup, set the new nonempty secret in the launch environment. Restart the Hub with the updated configuration.
- **Widget Hub** · On the hosting device, select **Regenerate** next to **Shared Secret** under **Settings → Multi-device Sync**.
- **Cloudflare Worker** · Update the secret on the deployed Worker using the [Worker deployment guide](../worker/README.md#deploy). Use the same account and environment, and [confirm the new version serves traffic](https://developers.cloudflare.com/workers/configuration/secrets/#secrets-on-deployed-workers).

[Verify authentication](#verify-hub-authentication) on the Hub before reconnecting, then reopen any SSH forward before updating clients. Stop standalone Agents and check the effective Hub URL, including launch overrides. If `--secret` or `TOKEN_MONITOR_SECRET` is set, update or unset that override. If a Hub URL override differs from the saved URL, update the secret in the launch environment instead of `tm settings`. Otherwise, confirm the URL shown in **Hub connection** matches the intended Hub before entering the new secret, then select **Save changes**. Run `tm doctor` with the same launch configuration. In widgets, select the affected Hub, use **Change connection**, verify **Hub URL**, enter the new **Secret** and select **Save**. Changing the widget’s secret clears its **Additional sync** choices. Review them after reconnecting, and wait for any pending title removal before enabling titles again.

### Title-sync state and migration

Title sync is off by default and needs both Hub permission and Agent consent. The widget’s title-display setting is separate. See the [title-sync API](API.md#put-apisynctitlesdeviceid) for revocation and legacy Agent cleanup.

- **Agent + Hub** · [Pause tunneled clients](#pausing-and-resuming-the-tunnel). Stop `tm`, then turn off the local Agent’s **Share session titles** in `tm settings`. Keep **Allow title sync** on if other devices’ titles should stay. Select **Save changes**, remove any `TOKEN_MONITOR_SYNC_SESSION_TITLES` override and restart the saved role.
- **Standalone Agent** · Stop the Agent or service. With the original Hub URL, secret, device ID and state directory, run `tm once --sync-session-titles=false` (checkout: `npm run agent:once -- --sync-session-titles=false`). This also uploads usage without titles. To skip the upload, delete the old device from the Hub and leave its Agent stopped. Deleting the device also removes its usage record.

Keep the original state directory until the Hub acknowledges removal. A pending request may still need the old secret and blocks title sharing for the same Hub URL and device ID. If cleanup stays pending after rotation, leave title sharing off for that device. Revocation cannot remove exports or backups.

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

- **Missing device** · Run `tm doctor` (checkout: `npm run agent -- doctor`) with the Agent’s launch configuration. Check the effective Hub URL, credentials, reachability and any [proxy settings](configuration.md#headless-agent--hub-env).
- **Missing SQLite module** · Confirm the terminal or service is using Node.js 22.22.0 or newer.
- **Wrong totals** · Use a unique device ID per machine and avoid overlapping collectors, including Windows and WSL. The Hub adds device totals.
- **Missing tool usage** · Check `tm preview`, the configured tools and the user account that owns the tool data.
