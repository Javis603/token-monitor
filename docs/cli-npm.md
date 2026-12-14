# Token Monitor CLI

Run the [Token Monitor](https://github.com/Javis603/token-monitor) Agent and Hub separately or together with Node.js 22.22.0 or newer. No Electron or checkout is required. Both `tm` and `token-monitor-cli` launch the same program. If another tool uses `tm`, use the full command.

Install a local build with `npm install -g /path/to/token-monitor-cli.tgz`, substituting the actual file path. Run `tm` to start the saved role. Without one, a saved Agent profile or a Hub URL identifies an Agent. A Hub host, port, data file or nonempty default Hub database identifies a Hub. A secret alone does not determine the role. If both or neither match, the terminal prompts for a role. For unattended use, specify `tm agent` or `tm hub` explicitly. Use `tm setup` to switch roles.

In **Agent + Hub**, the Agent sends to the Hub in the same process over loopback. Your separate Agent destination stays saved. Press Tab to switch dashboards, ← or → to change periods, ↑ or ↓ to select a device and inspect its usage, and q to stop both. Explicit commands such as `tm agent` and `tm hub` override the role for one run. Agent commands such as `tm once` and `tm doctor` use the independent Agent settings.

## Settings

Use `tm settings` in a terminal to edit the saved role. Select an item with ↑ or ↓ and Enter. Choose **Save changes** to apply your edits on the next start, or **Discard changes** to leave the files untouched. An inferred Hub can be edited directly. With no identifiable profile the command opens setup. Use `tm setup` to switch roles.

Session titles are private by default. The Hub must allow title sync and each Agent must opt in to sharing. Agent + Hub keeps the local sharing choice separate from the remote Agent. An explicit `TOKEN_MONITOR_SYNC_SESSION_TITLES` overrides both choices in combined mode. Changing the Agent’s Hub URL or device ID resets saved sharing consent.

Advanced settings cover file watching, usage limits, history, project statistics, session archives and WSL scanning on Windows. Hub settings accept an absolute `.sqlite` path. Stop the old Hub before reusing its file. Flags take precedence over environment variables, then saved settings.

## Switching from a Git checkout

You can keep updating the same checkout and running `npm run agent` or `npm run hub`. These commands still load the checkout’s `.env`. Use `npm run tm` for the role selector and `npm run tm -- settings` for saved preferences. The dedicated `npm run hub` always starts the Hub and shares its saved preferences with `npm run tm -- hub`. Flags and the checkout environment take priority. Use `npm run hub -- --plain` for logs. Installing the CLI does not move any data.

- **Agent** — Stop the old Agent before starting the new one. The same OS user and Token Monitor data directory share Agent settings and local state. If you used `TOKEN_MONITOR_SHARED_DIR`, keep the same absolute path. Pass your old environment variables to the new process or use `tm setup` for the Hub URL, secret, device ID and tools. Keep the same device ID on the same Hub to continue the existing device record.
- **Hub** — Stop the checkout Hub first. To keep its database, run `tm hub --dataFile "/absolute/path/to/checkout/data/devices.sqlite"` with the actual database path and the same network and authentication settings. For subsequent launches, set `TOKEN_MONITOR_DATA_FILE` in the shell or service environment. The flag applies to one launch. Keep the original file if you still use it.

## Dashboards

On larger terminals, each section has its own rounded frame. Press `b` to hide or show the frames. When history is visible, press `c` to switch between the filled and line charts.

The Agent shows local usage, recent sessions and sync status. With enough space it adds available percentage quotas and a history chart. The time next to a quota is the time until reset. The chart uses daily totals on Today and Month, and monthly totals on Total. The figures cover the displayed range.

The Hub ranks devices by tokens for the selected period. A filled dot marks a recent report. A half circle means the Hub considers the report stale, and an empty circle means the stale report is at least a day old. These are sync indicators, not network probes. The activity log highlights changes and skips repeated heartbeats. Small windows keep the device list and hide secondary details.

## Hub

Run `tm hub` to receive usage without scanning. Use `tm hub --plain` for service logs. With no secret the Hub listens only on localhost. For remote access, set `TOKEN_MONITOR_SECRET` and use a trusted private network or HTTPS proxy. The Hub reads its own settings and environment and does not use saved Agent credentials.

The default database is `hub/devices.sqlite` under the user's Token Monitor data directory. To reuse an existing standalone database, stop its previous server and pass `--dataFile /absolute/path/to/devices.sqlite`. See `tm hub --help` for options.

## Agent

Run `tm setup` and choose Agent to configure the Hub URL, shared secret, device ID and tracked tools. Use `tm agent` to start the Agent regardless of the saved role.

```sh
tm setup     # Choose a role and configure it
tm settings  # Edit settings for the saved role
tm version   # Print the CLI version (also --version or -v)
tm doctor    # Check local tools and Hub access without uploading
tm preview   # Scan locally and print usage JSON without uploading
tm once      # Collect and upload once
tm run       # Run continuously with plain logs
```

Quit the desktop collector before scanning in the same user environment. The first scan may download a pinned Tokscale build from GitHub Releases. The Agent checks its SHA-256 and caches it in the user's Token Monitor data directory. Setup, doctor and Hub do not download this build.

The data directory holds the role and Hub settings in `cli-config.json` and the separate Agent settings in `agent-config.json`. Protect both files because they can contain plain-text secrets. Environment variables take priority. The CLI ignores the working directory's `.env`. Costs are estimates at API rates. A trailing `+ ?` excludes tokens with unknown prices.

## Updates

Run `tm update --check` to check your npm registry without installing. For a global npm installation, stop the Agent and Hub, run `tm update`, then restart them. Both commands use the registry’s `latest` tag. The CLI only installs a newer version. Check the result with `tm --version`. For unpublished local builds, install the newer tarball instead. Settings and databases live outside the installation.

The interactive Agent, Hub and Agent + Hub dashboards check npm for updates 15 seconds after launch, then every two hours while current or hourly when an update is available. A footer hint appears when a newer version is available. Set `TOKEN_MONITOR_UPDATE_CHECK=0` or `NO_UPDATE_NOTIFIER=1` to disable automatic checks. Plain logs (including `tm hub --plain`), non-interactive runs and one-shot commands do not check automatically.

See the [headless guide](https://github.com/Javis603/token-monitor/blob/main/docs/headless-agent.md) for environment variables and service settings. Replace `npm run agent --` with `tm` in source examples.
