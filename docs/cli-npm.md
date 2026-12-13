# Token Monitor CLI

Run the [Token Monitor](https://github.com/Javis603/token-monitor) Agent and standalone Hub independently with Node.js 22.22.0 or newer. No Electron or checkout is required. Both `tm` and `token-monitor-cli` launch the same program. If another tool uses `tm`, use the full command.

Install a local build with `npm install -g /path/to/token-monitor-cli.tgz`, substituting the actual file path. Run `tm` in a terminal to choose a role on first use. Once the Agent is configured, `tm` opens its dashboard. Use the arrow keys to change periods and `q` to quit.

## Hub

Run `tm hub` to receive usage without scanning. With no secret the Hub listens only on localhost. For remote access, set `TOKEN_MONITOR_SECRET` and use a trusted private network or HTTPS proxy. The Hub reads its own environment and does not use saved Agent credentials.

The default database is `hub/devices.sqlite` under the user's Token Monitor data directory. To reuse an existing standalone database, stop its previous server and pass `--dataFile /absolute/path/to/devices.sqlite`. See `tm hub --help` for options.

## Agent

Run `tm agent` to configure the Hub URL, shared secret, device ID and tracked tools. To host and collect on one machine, leave `tm hub` running and use `tm agent` in a second terminal with `http://127.0.0.1:17321`.

```sh
tm setup     # Review or change Agent settings
tm doctor    # Check local tools and Hub access without uploading
tm preview   # Scan locally and print usage JSON without uploading
tm once      # Collect and upload once
tm run       # Run continuously with plain logs
```

Quit the desktop collector before scanning in the same user environment. The first scan may download a pinned Tokscale build from GitHub Releases. The Agent checks its SHA-256 and caches it in the user's Token Monitor data directory. Setup, doctor and Hub do not download this build.

Settings, including the shared secret in plain text, are stored in `agent-config.json` in that directory. Protect this file. Environment variables take priority. The CLI ignores the working directory's `.env`. Costs are estimates at API rates. A trailing `+ ?` excludes tokens with unknown prices.

## Updates

Run `tm update --check` to check your npm registry without installing. For a global npm installation, stop the Agent and Hub, run `tm update`, then restart them. Both commands use the registry’s `latest` tag. The CLI only installs a newer version. Check the result with `tm --version`. For unpublished local builds, install the newer tarball instead. Settings and databases live outside the installation.

The interactive Agent dashboard checks for updates 15 seconds after launch, then every two hours while current or hourly when an update is available. A footer hint appears when a newer version is available. Set `TOKEN_MONITOR_UPDATE_CHECK=0` to disable this check. The Hub, plain logs and one-shot commands never check automatically.

See the [headless guide](https://github.com/Javis603/token-monitor/blob/main/docs/headless-agent.md) for environment variables and service settings. Replace `npm run agent --` with `tm` in source examples.
