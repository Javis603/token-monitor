# Run the Hub with Docker

The Hub image is published to `ghcr.io/javis603/token-hub`. It runs the Node Hub without the desktop widget or collector.

From a checkout, create a `.env` file with the shared secret your devices will use:

```dotenv
TOKEN_MONITOR_SECRET=replace-with-a-private-secret
```

The secret is required: without it the Hub only binds to loopback inside the container, so nothing outside can reach it.

Session-title sync is an optional Hub-side opt-in and is disabled by default. Set `TOKEN_MONITOR_SYNC_SESSION_TITLES=1` in `.env` to allow the Hub to store session titles; this is separate from the per-device opt-in. **Set this before starting the Hub with an existing data store.** If the Hub starts with this unset or set to `0`, existing stored session titles are permanently redacted.

Start the Hub:

```bash
docker compose pull
docker compose up -d
```

Compose maps host port `17321` to container port `17321` and stores the Hub's SQLite database in the `token-monitor-data` volume. See [Hub storage](configuration.md) for backups and importing an older `devices.json`. Configure each device with `http://your-hub-host:17321` and the same secret.

## Publish a Hub release

Push an app version tag (`v<version>`) to trigger `.github/workflows/release-hub.yml` alongside the desktop release. The workflow publishes `ghcr.io/javis603/token-hub:<version>` and publishes `latest` for stable semantic-version tags.

Compose uses `latest` by default. To pin a deployment, change its image to a published version, in the form `ghcr.io/javis603/token-hub:<version>`.

GHCR creates the package as private on first publish. Make it public in the package settings so `docker compose pull` works without logging in.
