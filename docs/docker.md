# Run the Hub with Docker

The Hub image is published to `ghcr.io/johannes7k75/token-hub`. It runs the Node Hub without the desktop widget or collector.

From a checkout, create a `.env` file with the shared secret your devices will use:

```dotenv
TOKEN_MONITOR_SECRET=replace-with-a-private-secret
```

The secret is required: without it the Hub only binds to loopback inside the container, so nothing outside can reach it.

Start the Hub:

```bash
docker compose pull
docker compose up -d
```

Compose maps host port `17321` to container port `17321` and stores Hub data in the `token-monitor-data` volume. Configure each device with `http://your-hub-host:17321` and the same secret.

## Publish a Hub release

Push an app version tag (`v<version>`) to trigger `.github/workflows/release-hub.yml` alongside the desktop release. The workflow publishes both `ghcr.io/johannes7k75/token-hub:<version>` and `ghcr.io/johannes7k75/token-hub:latest`.

Compose uses `latest` by default. To pin a deployment, change its image to a published version, such as `ghcr.io/johannes7k75/token-hub:0.86.1`.

GHCR creates the package as private on first publish. Make it public in the package settings so `docker compose pull` works without logging in.
