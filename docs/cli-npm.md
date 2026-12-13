# Token Monitor CLI

Run the [Token Monitor](https://github.com/Javis603/token-monitor) Agent and Hub separately or together with Node.js 22.22.0 or newer. No Electron or checkout is required. Both `tm` and `token-monitor-cli` launch the same program. If another tool uses `tm`, use the full command.

Install a local build with `npm install -g /path/to/token-monitor-cli.tgz`, substituting the actual file path. Run `tm` in a terminal to choose **Agent**, **Hub** or **Agent + Hub** on first use. Run `tm` again to start the saved role. Existing Agent settings or a configured environment continue to work. Use `tm setup` to switch roles.

In **Agent + Hub**, the Agent sends to the Hub in the same process over loopback. Your separate Agent destination stays saved. Press Tab to switch dashboards, ← or → to change periods, ↑ or ↓ to select a device and inspect its usage, and q to stop both. Explicit commands such as `tm agent` and `tm hub` override the role for one run. Agent commands such as `tm once` and `tm doctor` use the independent Agent settings.

## Dashboards

On larger terminals, each section has its own rounded frame. Press `b` to hide or show the frames. When history is visible, press `c` to switch between the filled and line charts.

The Agent shows local usage, recent sessions and sync status. With enough space it adds available percentage quotas and a history chart. The time next to a quota is the time until reset. The chart uses daily totals on Today and Month, and monthly totals on Total. The figures cover the displayed range.

The Hub ranks devices by tokens for the selected period. A filled dot marks a recent report. A half circle means the Hub considers the report stale, and an empty circle means the stale report is at least a day old. These are sync indicators, not network probes. The activity log highlights changes and skips repeated heartbeats. Small windows keep the device list and hide secondary details.

## Hub

Run `tm hub` to receive usage without scanning. Use `tm hub --plain` for service logs. With no secret the Hub listens only on localhost. For remote access, set `TOKEN_MONITOR_SECRET` and use a trusted private network or HTTPS proxy. The Hub reads its own settings and environment and does not use saved Agent credentials.

The default database is `hub/devices.sqlite` under the user's Token Monitor data directory. To reuse an existing standalone database, stop its previous server and pass `--dataFile /absolute/path/to/devices.sqlite`. See `tm hub --help` for options.

## Agent

Run `tm agent` to configure the Hub URL, shared secret, device ID and tracked tools.

```sh
tm setup     # Choose a role and configure it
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
