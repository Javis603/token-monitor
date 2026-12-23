# Leaderboard service

Public community ranking for Token Monitor: a Cloudflare Worker with a D1 database. Only the maintainer deploys it. It shares nothing with the self-hosted Hub in `worker/`, and it may import dependency-free modules from `src/shared/`.

## Run locally

```bash
cd leaderboard
npm install
printf 'GITHUB_CLIENT_ID=x\nGITHUB_CLIENT_SECRET=x\nSESSION_SECRET=x\nADMIN_TOKEN=x\n' > .dev.vars
npm run migrate:local
npm run dev
curl "http://localhost:8787/__scheduled"   # rebuild the boards now
```

To try the App against it, start the App with `TOKEN_MONITOR_LEADERBOARD_URL=http://localhost:8787`. Without that variable the App shows nothing and sends nothing. Signing in needs a real GitHub OAuth App in `.dev.vars`.

Tests are in `tests/leaderboard/` and `tests/electron/leaderboard*.test.js` and run with the repository's `npm test`. They use an in-memory SQLite database and a fake GitHub.

`npm run update:prices` refreshes `src/prices.json` from LiteLLM's public list. After a deploy the rebuild job re-prices existing accounts a few at a time.

## Deploy

Once, from a computer signed in with `npx wrangler login`:

1. `npx wrangler d1 create token-monitor-leaderboard`, then put the printed id in `wrangler.toml` as `database_id`. The id is not a secret.
2. `npx wrangler d1 migrations apply LEADERBOARD --remote` and `npx wrangler deploy`. The second prints the service address.
3. Create a GitHub OAuth App at <https://github.com/settings/applications/new>. The callback is `<service address>/auth/callback`; it needs no permissions.
4. `npx wrangler secret put` for each of `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `SESSION_SECRET` and `ADMIN_TOKEN`. Use `openssl rand -hex 32` for the last two.
5. In the repository settings, add an environment named `leaderboard` limited to `main`, with the secrets `CLOUDFLARE_API_TOKEN` (permissions: Workers Scripts edit, D1 edit) and `CLOUDFLARE_ACCOUNT_ID` and the variable `TOKEN_MONITOR_LEADERBOARD_URL`.

After that, run the **Deploy leaderboard** workflow from the Actions tab. It tests, migrates, deploys and checks that the service answers. Migrations run before the new code, so they must keep the running version working. `npx wrangler rollback` returns to the previous version but does not undo a migration.

The website shows the ranking once the repository itself, not only that environment, has the variable `TOKEN_MONITOR_LEADERBOARD_URL` and the Pages workflow runs again. Leave it unset during a private trial.

### Private trial

Testers run a build that contains the leaderboard with the address in its environment, for example `open --env TOKEN_MONITOR_LEADERBOARD_URL=<address> -a "Token Monitor"` on macOS, or `setx TOKEN_MONITOR_LEADERBOARD_URL <address>` and a restart on Windows. Everyone else sees nothing. Anyone who knows the address can still read the ranking and sign in, so do not post it.

## Review

The checks in `src/review.js` hold back accounts with unusual usage. With `LEADERBOARD_URL` and `LEADERBOARD_ADMIN_TOKEN` set:

```bash
npm run review                      # who is waiting, and why
npm run review -- <login>           # latest and flagged days
npm run review -- <login> approve   # or hide
```

Approving clears the reasons seen so far. A new unusual day can hold the account again.

## API

| Route | Caller | Purpose |
|---|---|---|
| `GET, POST /login`, `GET /auth/callback` | Browser | GitHub sign-in, then a redirect to the App on `127.0.0.1` with a one-time code |
| `POST /v1/token` | App | Swap that code and the PKCE verifier for an upload key |
| `POST /v1/usage` | App, upload key | Send changed days |
| `GET, PATCH, DELETE /v1/me`, `DELETE /v1/me/devices/:id` | App, upload key | Status, live setting, leave, sign a device out |
| `GET /account` | Browser | Sign out devices or erase data without the App |
| `GET /v1/board?period=&sort=&offset=&near=` | Anyone | Ranking, 50 a page. `period` is `day`, `week`, `month`, `all` or `YYYY-MM` |
| `GET /v1/people/:login`, `GET /v1/people?logins=`, `GET /v1/search?q=` | Anyone | Personal page, followed people, name search |
| `GET /v1/tools`, `GET /v1/models` | Anyone | Totals by tool and model, rebuilt hourly |
| `GET /v1/model-names` | App | Model names with a public price. The App replaces every other name before it uploads |
| `GET /v1/admin/review`, `GET /v1/admin/accounts/:login`, `POST /v1/admin/accounts/:id` | Maintainer, `ADMIN_TOKEN` | Review queue, one account's days, `approve` or `hide` |

An upload is `{ offset, sources: [{ id, days: [{ date, tools, models }] }] }`. `offset` is minutes east of UTC and `id` is a 32-digit hash, never a device name. Row layouts are at the top of `src/usage.js`.

## App side

`src/electron/renderer/leaderboardView.js` draws the page in both the widget and the Dashboard, which uses its `wide` layout. `src/electron/leaderboard/` signs in, decides when to upload and leaves. The upload key is in the App's credential store. `userData/leaderboard.json` remembers what was sent, so only changed days go out. Usage changes trigger an upload, never a timer alone, and never sooner than the interval the service last returned or the slower pace the person chose. A withdrawn device and the rest of a long history do not wait for that pace.

## Rules worth keeping

- **Uploads replace, never add.** A day belongs to one account, source device and date. Totals are recomputed from stored days, so a repeated or late upload cannot drift.
- **A signed-in device speaks for itself.** Copies of its usage relayed by another device are ignored.
- **Account-wide tools take the largest copy.** Every device reports the same Cursor account. Two Cursor accounts on two devices are therefore under-counted.
- **Cost is always the public list price.** The App allows custom prices. The reported cost only splits a day's cost between tools.
- **Model names without a public price are never published.** They appear as `other`, their tokens count and their cost is marked as missing. `STANDS_FOR` in `src/prices.js` prices routing names such as `codex-auto-review` as the model tokscale picks for them, so the board agrees with the App.
- **`accounts.rev` guards every usage write.** A concurrent upload makes the batch fail and retry from fresh data.
- **Public reads come from Workers Cache.** The cache answers repeats without running the Worker and joins simultaneous misses into one run. Each rebuild invalidates the `public` tag and leaving purges it. Its key ignores headers, so a public answer must never depend on who asks.
- **New members do not wait.** The job runs every minute and rebuilds when five minutes have passed or when someone's first upload or approval set `joined_at`. It is a separate run because an upload has no CPU time left for a rebuild.
- **Unchanged uploads write nothing.** The free D1 plan allows 100,000 written rows a day. `chooseInterval()` stretches the upload interval as that limit gets close.
- **Leaving edits closed boards too.** They store account ids. A maintainer-hidden account leaves only its numeric id, so it cannot rejoin to reset the decision.

The Workers free plan allows 10 ms of CPU per request. A year of history from two devices takes about 30 ms, so the App sends a long history in whole months of about 120 device days at a time (about 5 ms), at least 60 seconds apart (`MAX_DAYS_PER_UPLOAD`).
