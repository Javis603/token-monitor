# Leaderboard service

Public community ranking for Token Monitor: a Cloudflare Worker with a D1 database. Only the maintainer deploys it. It shares nothing with the self-hosted Hub in `worker/`, and it may import dependency-free modules from `src/shared/`.

## Run locally

```bash
cd leaderboard
npm install
printf 'GITHUB_CLIENT_ID=x\nGITHUB_CLIENT_SECRET=x\nSESSION_SECRET=x\n' > .dev.vars
npm run migrate:local
npm run dev
curl "http://localhost:8787/__scheduled"   # rebuild the boards now
curl "http://localhost:8787/__scheduled?cron=40+19+*+*+*"   # update the prices now
```

To try the App against it, start the App with `TOKEN_MONITOR_LEADERBOARD_URL=http://localhost:8787`. Without that variable the App uses the public service, and with an empty one it shows nothing and sends nothing. Signing in needs a real GitHub OAuth App in `.dev.vars`.

Tests are in `tests/leaderboard/` and `tests/electron/leaderboard*.test.js` and run with the repository's `npm test`. They use an in-memory SQLite database and a fake GitHub.

From the repository root, run `node scripts/benchmark-leaderboard.js` to rebuild all ten rankings for 10,000, 40,000, 50,000 and 100,000 synthetic accounts. Pass counts as arguments to try other sizes. The script checks part sizes against [D1's row limit](https://developers.cloudflare.com/d1/platform/limits/), rank index page sizes, daily rank coverage and pages across part boundaries. It reports rebuilds with unchanged scores, local row changes and reads for a profile, a neighbourhood and lists of 20 and 200 follows. Timings are for local, uncached requests with in-memory SQLite. They do not measure edge latency or enforce Worker CPU and memory limits.

`src/prices.json` is the price list a new database starts from. The service updates its own copy every day (see [Prices](#prices)), so `npm run update:prices` is only for replacing that copy by hand.

## Deploy

Before deploying or merging changes that enable profile links, proxy the website hostname through Cloudflare and verify that GitHub Pages serves the website and other projects over HTTPS with Full (strict) TLS. Keep the website route in `wrangler.toml` aligned with `SITE_URL`. A DNS-only record bypasses the Worker and Pages returns 404 for profile links. Enable the leaderboard in the Pages build.

Deploy Pages and the Worker from the same revision before announcing profile links. During the cutover, mixed versions can return a 404 or serve HTML with missing scripts. If either deployment fails, finish both deployments or roll back both to the same working revision. Check a direct visit in a fresh browser after cached HTML expires. Verify that the stylesheet and script load from `/token-monitor/leaderboard/` and the profile opens with its numeric ID.

Also check a shared profile with `curl -i https://javis-ai.com/token-monitor/u/<login>` (substitute a public login). Expect HTTP 200, the account's Open Graph title and a canonical URL without query parameters. An unknown login should return 404. Follow the profile’s `og:image` URL and check for a 1200 × 630 PNG showing the correct @login. The card shows the display name above the login when Inter covers the entire name. Otherwise it centers the login beside the avatar. The Worker bundles Inter and resvg WASM. A HEAD request checks visibility and identity without loading usage or rendering an image. On a GET cache miss the Worker reads the public profile and requests the avatar from GitHub by numeric ID, falling back to the login initial if unavailable. The PNG shares the public cache tag and one-minute expiry. Other sites may keep their own copies.

Once, from a computer signed in with `npx wrangler login`:

1. `npx wrangler d1 create token-monitor-leaderboard`, then put the printed id in `wrangler.toml` as `database_id`. The id is not a secret. Set the service address, a subdomain of a domain in the same Cloudflare account, in `routes` and `SERVICE_URL`.
2. `npx wrangler d1 migrations apply LEADERBOARD --remote` and `npx wrangler deploy`. The second creates the subdomain.
3. Create a GitHub OAuth App at <https://github.com/settings/applications/new>. The callback is `<service address>/auth/callback`; it needs no permissions.
4. `npx wrangler secret put` for each of `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` and `SESSION_SECRET`. Use `openssl rand -hex 32` for the last one. Set your GitHub account number as `MAINTAINER_ID` in `wrangler.toml`.
5. In the repository settings, add an environment named `leaderboard` limited to `main`, with the secrets `CLOUDFLARE_API_TOKEN` (permissions: Workers Scripts edit, D1 edit and, for the domain, Workers Routes edit) and `CLOUDFLARE_ACCOUNT_ID` and the variable `TOKEN_MONITOR_LEADERBOARD_URL`.

After that, the **Deploy leaderboard** workflow runs on every merge to `main` that changes the service, including the shared files it imports. It can also be run from the Actions tab. It tests, migrates, deploys and checks the published ranking format against `BOARD_FORMAT`. Migrations run before the new code. After launch, keep the running version working until the new Worker takes over.

The pre-launch migration `0005_full_history.sql` drops `accounts.starts`, discards unused upload keys and signs out every device on accounts with a saved or pending history limit. Uploaded usage stays. Deploy the full-history Worker immediately after migration. Until it is live, account reads and uploads that require the removed column can fail. Do not roll back to a Worker that reads that column.

The first deployment with `SESSIONS` applies the `desktop-v1` SQLite Durable Object migration. Test an authenticated upload, account read and ranking read before enabling desktop sessions. For an App rollback, set `TOKEN_MONITOR_LEADERBOARD_SESSIONS=0` and restart. To disable upgrades service-wide, remove the binding and redeploy while retaining the class export and migration history. Existing clients fall back to HTTP on the next failed handshake. D1 remains authoritative.

### Ranking format changes and rollback

Change `BOARD_FORMAT` whenever a reader would misinterpret a previous publication. The minute job rebuilds all rankings and the personal rank index from account figures and stamps `meta.board_format` in the same D1 batch. While the stored format differs, ranking requests return an uncached 503 with a 60-second retry delay. The deploy check waits for the new format. If it fails, check the scheduled job and D1 errors before retrying.

The **Deploy leaderboard** and **Pages** workflows run independently. Stage changes that require new response fields in two merges.

1. Merge the Worker changes first and wait for **Deploy leaderboard** to succeed.
2. Check the deployed service. Confirm that `/v1/people?ids=<id>&refresh=1` includes `version` and that `/v1/board?near=<unranked-id>&refresh=1` returns `404 not_ranked` with `version`, `builtAt` and `people`.
3. Merge the website and renderer changes, then release the App. If shipping in one merge, configure required approval for the `github-pages` environment before merging and approve the deployment only after step 2.

Keep these fields when rolling back the Worker. Existing clients treat a Nearby 404 as a missing rank. Clients that check publication versions cannot confirm a missing rank from an older Worker’s unversioned 404.

Only roll back the Worker within the same format. `wrangler rollback` leaves D1 as it is. A single-row reader cannot serve numbered parts, and its next build can exceed D1's row limit. If an incompatible Worker ran, redeploy the current code. On a fresh `/v1/board?refresh=1` request, verify both the `X-Board-Format` header and a `builtAt` after recovery. An older removal writer can leave the format marker intact while invalidating the first-page copy. Previously cached responses can take a minute to expire. Leave accounts, usage and trend history intact.

Apps in use keep the service address they were released with, `SERVICE_URL` in `src/electron/leaderboard/index.mts`. To change it, add the new one to `routes` and leave the old one there until those Apps are gone.

The website shows the ranking once the repository itself, not only that environment, has the variable `TOKEN_MONITOR_LEADERBOARD_URL` and the Pages workflow runs again. Without it the site is built without the page.

## Review

The checks in `src/review.js` hold back accounts with unusual usage. Open `<service address>/review` and sign in with the GitHub account in `MAINTAINER_ID`: it lists who is waiting, and each account's page shows the reasons, the daily usage and the buttons to approve or hide. Search by GitHub username. If more than one account has used the same name, choose by GitHub ID. Review links and actions use that ID.

The surge check and the review page compare each day with the median of up to 30 previous days with positive token usage. At least seven such days are required. A surge must exceed both 5 billion tokens and 20 times that median. The page uses the latest records, which may include corrections made after the review began.

The rewrite check compares the combined usage of records changed by one upload that are more than seven days old and already stored for the same device and date. Filling in missing days still counts toward usage and the other review checks.

Approving clears the reasons on the page. A new unusual day can hold the account again, and so can an approved one that doubles. A rewrite's date is the day the upload arrived, so approving one covers later uploads of the same or a smaller size, even on another day.

For a Discord message when someone is held back, create a webhook in a private channel (**Edit Channel > Integrations > Webhooks**) and store its address with `npx wrangler secret put DISCORD_WEBHOOK_URL`. Anyone with that address can post in the channel, so it never goes in the code. If it leaks, delete the webhook in Discord and store a new one.

## Prices

Every day the service reads LiteLLM's public price list and stores the result in the `prices` table. The rebuild job then prices existing accounts again, a few at a time. Nobody reads a list before it counts, so `src/priceList.js` is careful:

- A model that left LiteLLM's list keeps its last price, so past usage keeps its cost.
- A price that became more than three times higher or lower counts once three daily lists in a row have it.
- A list that cannot be read, or has lost most of its models, is ignored until the next day. The failed run shows under **Workers > Cron Events** in the Cloudflare dashboard.

To take a new price at once, run `npm run update:prices`, read the change and deploy: the newer of the deployed and the stored list is used.

## API

| Route | Caller | Purpose |
|---|---|---|
| `GET, POST /login`, `GET /auth/callback` | Browser | GitHub sign-in, then a redirect to the App on `127.0.0.1` with a one-time code |
| `GET /joined` | Browser | Where the App sends the browser once it holds its key |
| `GET /signin` | Website | GitHub sign-in, then back to `SITE_URL` with the account number, username and display name. No key, nothing stored |
| `POST /v1/token` | App | Swap that code and the PKCE verifier for an upload key. `leaveOut` and `include` list the devices to leave out and to count again. These choices take effect on first use of the key |
| `DELETE /v1/token` | App, upload key | Sign out this device. Its days stay |
| `GET /v1/session` | App, upload key | Optional WebSocket upgrade. Frames accept `me`, `usage` followed by a space and the upload JSON, or a public GET path for board, people or a numeric profile. Replies carry the HTTP status, response text, retry interval and cache policy where applicable |
| `POST /v1/usage` | App, upload key | Send changed days |
| `GET, PATCH, DELETE /v1/me` | App, upload key | Status, live setting, devices to leave out or include, a new `source` for this device, leave |
| `GET /account` | Browser | Sign out devices or erase data without the App |
| `GET /review`, `GET, POST /review/:id` | Browser, maintainer | Accounts held back, one account's days, `approve` or `hide` |
| `GET /v1/board?period=&sort=&offset=&near=` | Anyone | Ranking, 50 a page. Set `near` to a GitHub ID to center the results on that account. Alternatively, `around=<id>` includes its neighbourhood alongside a normal page in the same publication. Cold opens use a shared public URL. Set `limit=100` to read two adjacent blocks at once. Only a response with `limit: 100` covers the pair. Otherwise fetch the second block separately. Refreshes can request `around` once if the previous rows lack the reader’s rank or the row needed for the gap. The website can request `tools=1` for the tool chart alongside the page. If a combined request returns HTTP 500 or stalls for 7.5 seconds, clients retry the plain page once within the original deadline. They fetch missing extras separately. Only combine pages with the same `version`. A `404 not_ranked` includes `version`, `builtAt` and `people` only when the account was absent from that publication. A published rank that is no longer public gets an unversioned 404. `period` is `day`, `yesterday`, `week`, `month` or `all` |
| `GET /v1/people?replay=1&ids=…` | Anyone | Daily UTC global ranks for up to 50 selected public accounts (one page) over the last 14 days. Use `period=week` or `month`, which begin at the current UTC week or month, or `all`, and `sort=tokens` or `cost`. History entries are `[UTC date, global rank, tokens, USD cost]`. Missing ranks are omitted. Ranks before migration `0006` have null amounts, and so do weekly ranks from before the service recorded the week’s amounts. The daily rank update keeps 13 closes alongside the current published totals, without recalculating older figures from later uploads. |
| `GET /v1/profiles/:id`, `GET /v1/people?ids=`, `GET /v1/search?q=` | Anyone | Profile by GitHub ID, followed people with board totals and ranking `version` (up to 200 distinct IDs, otherwise HTTP 400), name search |
| `GET /token-monitor/u/:login` | Anyone | Website origin only. HTML and social metadata for a unique public GitHub login, ignoring case |
| `GET /token-monitor/u/:login/:id.png` | Anyone | Website origin only. Social preview for a unique public login matching the GitHub ID |
| `GET /github/:id` | Anyone | Redirect older Apps to the saved GitHub login of a public profile, or return 404 |
| `GET /v1/tools`, `GET /v1/models` | Anyone | Totals by tool and model, rebuilt every five minutes |
| `GET /v1/model-names` | App | Public model names. The App never uploads any other name |

`HEAD` is answered wherever `GET` is, and `OPTIONS` everywhere, for browsers on another site. Any other method gets `405` and an `Allow` header.

Website links use `/token-monitor/u/<GitHub login>`. A direct visit resolves the login recorded at sign-in, so a renamed account’s old link may stop working or point to a new owner. Ambiguous names return 404. External GitHub links open the displayed username directly. It updates when the person signs in to the App again, so a link can be stale after a rename. In-app navigation, follows, nearby rankings and moderation use GitHub IDs. Rank history and best rank are available for the week, month and all-time rankings. The history of a week or month begins on its first day in the person’s own time zone, and rank changes are left out until the new period has a daily close. Today has none, because everyone’s day begins at another hour.

An upload is `{ offset, sources: [{ id, allTime?, days: [{ date, tools, models }] }] }`. `offset` is minutes east of UTC and `id` is a 32-digit hash, never a device name. Row layouts are at the top of `src/usage.js`.

## App side

The widget and Dashboard share one desktop WebSocket by default on the official service. Custom servers stay on HTTP unless you set `TOKEN_MONITOR_LEADERBOARD_SESSIONS=1` and restart the App. Only a pending upload of at most 192 KiB can open it, while signed in with sharing active on a direct route. Account checks, automatic ranking refreshes and a separate personal rank lookup after the list appears can reuse an idle connection. Clicks, scrolling, manual refreshes, profiles, overlapping operations, proxy routes, larger uploads and all website reads use HTTP.

The ordinary first page uses a shared HTTP URL without the reader’s account number. If the list cannot supply the personal rank, the App displays the list first and fetches the rank separately. Selecting Nearby directly still uses HTTP on a cache miss. With sessions enabled, if the edge returns a publication older than one the App has seen, it retries once over HTTP with `refresh=1` within the same deadline.

Cloudflare assigns one hibernating Durable Object per account with an APAC location hint. The socket attachment carries hashes of the device key and network and, for active keys, the public account number. An upload checks the current key in its D1 snapshot. Account reads check the key and read device choices in one query over either transport. A new key first applies its choices and reads back the result. Revocation still takes effect on an open socket. Public reads use the same handlers and rate limits as HTTP.

The App allows two seconds for a handshake or a read before falling back to HTTP. An upload sent without an acknowledgement stays pending for the normal scheduler to avoid sending it twice. After a connection failure the App uses HTTP for 60–120 seconds. It sends protocol pings every 45 seconds through Undici and releases the socket after 30 minutes of inactivity, on resume from sleep, pause, account or proxy settings changes, or quit.

The widget and Dashboard share identical reads queued in the same turn. A later caller can reuse a fresh response as described below, but never joins a request already in flight.

The widget and Dashboard each keep their own device choices while the join page is open. Every sign-in requires this computer’s history in the preview, even when signing back in or switching accounts. The join page drops a stale preview when local history becomes unavailable and refreshes it when collection recovers. It never starts sign-in automatically. Retry reads the preview again after a failed read. If history is still loading after one minute, Retry requests a full scan before reading the preview again. Already signed-in members can still manage synced devices while local history loads. Before opening GitHub and again before exchanging the sign-in code, the App checks the device list in the window where the person clicked Join. A change refreshes the preview and requires another click. If an excluded device stops syncing, it stays excluded when it returns, even after sign-in. New devices are included by default. Cancelling or timing out ends either check without waiting for the Hub to respond.

Joining shares all available history for the selected devices. Both the join page and **What is uploaded** show the date range, number of distinct days with usage, total tokens and cost. The daily breakdown opens on today when available, otherwise the newest included day. Picking another date changes the breakdown and sample JSON locally. It leaves the sharing choices and upload schedule alone. The App uses the same redacted daily rows for the example and the upload, which can batch multiple days and omit unchanged ones.

`src/electron/renderer/leaderboardView.js` draws the page in both the widget and the Dashboard, which uses its `wide` layout. `src/electron/leaderboard/` signs in, decides when to upload, signs out and leaves. The upload key is in the App's credential store. `userData/leaderboard.json` remembers what was sent, so only changed days go out. Automatic uploads send changed usage about every five minutes while the leaderboard is visible in either window. With both views hidden, including a widget collapsed into a bubble, the App batches changes and routine device checks at 25-minute intervals. Discovering a sign-out lets the next upload take over that device without waiting another background interval. A longer interval from the service or a manually chosen pace takes precedence. A device included again and the rest of a long history do not wait for that pace. In Automatic mode, opening the page may send as early as a minute after the last upload, unless the service has stretched its interval. The App marks days as pending before sending them so it can retry if the reply is lost.

## Rules worth keeping

- **Uploads replace, never add.** A day belongs to one account, source device and date. Totals are recomputed from stored days, so a repeated or late upload cannot drift.
- **A signed-in device speaks for itself.** The App waits for a complete local History scan before sharing its own days. A startup preview or an older synced copy could lower past totals and trigger a rewrite review when the scan finishes. Other devices can still sync in the meantime. During an iCloud Device ID change, the App withholds both identities from leaderboard uploads until iCloud confirms the handoff. Copies of its usage relayed by another device are ignored. `/v1/me` and `/v1/usage` list the devices this goes for as `signedIn`, so the Apps do not send for them. Once one signs out, another device sends all its days again, as the service may hold other ones by then.
- **A key counts from its first use.** The answer that carries it can get lost. Until the App has used it, `keys.choice` holds what was chosen while signing in, no usage is deleted and the key this device had before still works. If it had none, other devices can still send for it.
- **A device left out is left out of the account.** `accounts.left_out` lists them. Its days go, it is signed out and copies relayed by any other device are ignored, until one of them includes it again or it signs in itself. Each App keeps a copy of the list and follows the one that `/v1/me` and `/v1/usage` answer with.
- **A device follows its Device ID.** Its source is a hash of that ID, by which the other devices know it too. After a change the App gives its key the new source. The stored days move along, and the old one is left out, so that a late copy does not count twice.
- **Account-wide tools take the largest copy.** Every device reports the same Cursor account. Two Cursor accounts on two devices are therefore under-counted.
- **Cost is what the App reported.** Only the App sees each request, and long requests, faster service and longer caches are dearer. Priced from a day's totals instead, the same usage would change its cost when its token types arrive by sync. The model's dearest public prices are the limit, see `modelCost()`, because the App allows custom prices. Without a reported cost the plain public price applies.
- **Old days of a synced device lose their token types.** Device sync carries them for 30 days. Such a day never replaces a fuller copy of the same usage. Its upload then carries `allTime`, the types of its whole history, for the personal page. Signing in on that device sends the full days.
- **Model names that may be private never leave the computer.** A name is public when it has a public price, or when it is in `TOOL_MODELS`: the few a tool gives by itself to a model without a price, such as Devin's SWE models. Never add a name there that a person can choose. Tools also log internal names such as `gemini-4-neon-control`. The App asks its tokscale which model that is and uploads the public name, so nobody keeps a list of such names here. Tokscale can guess wrong from a name alone, so the App keeps a match only when its price gives the cost the App already shows. Otherwise the model is sent as `other` with the App's cost, which also covers a new model until the daily price list has it.
- **`accounts.rev` guards every usage write.** A concurrent upload, sign-in or review decision makes the batch fail and retry from fresh data. So does signing out, which then refuses the upload.
- **Public reads come from Workers Cache.** Explicit refreshes use `refresh=1` and return `no-store`. The cache key ignores headers, so public answers must never depend on who asks. Rankings and tool and model totals expire by the next expected publication (the earlier boundary for a combined response), within 60 seconds and without background revalidation. If less than a second remains or a build is late, cache the result for up to five seconds to protect D1. Other answers stay fresh for up to 30 seconds. Background revalidation and [serving stale data on Worker errors](https://developers.cloudflare.com/workers/cache/debugging/#cf-cache-status-stale-appears-unexpectedly) share the remaining time, up to another 30 seconds. Set `stale-if-error=0` on rankings and totals. Count the read and both cache windows within the [one-minute cache limit](../docs/privacy.md#community-leaderboard), even if purging the `public` tag fails.
- **Refresh intervals.** The minute job publishes people rankings every minute and includes tool and model totals every five minutes. The website uses each list's build time and interval. For bundled tools it counts `servedAt - toolMix.builtAt` plus the HTTP `Age` against the five minutes, even when the ranking expires sooner. If the summary scan fails, rankings still update and the next minute retries the totals. The service adjusts upload pacing at most once an hour.
- **Pages share a ranking version.** The publication batch and every removal increment `meta.board_version`. Read it in the same snapshot as the ranking. `builtAt` only dates the build and stays unchanged on removal. The App and website keep the scroll position across publications. They refresh the visible 50-person blocks, leave placeholders for older blocks and fetch those only when they come into view. Two adjoining blocks can share one 100-place response, including the first pair on a manual refresh or when returning with a rank outside those blocks. They retry stale blocks once without the cache and use the visible rows for the reader’s rank and neighbours when possible.
- **Visible views refresh every five minutes.** Returning to the list checks freshness against the build time and remaining cache lifetime. A recent upload brings the App’s next check forward to just after the next expected publication. An open profile refreshes instead of the list. The App bypasses the profile cache for manual refreshes and for the check after your own upload. Closed or hidden views do not poll. Ordinary checks use cacheable URLs. The widget and Dashboard can share the last public first page, neighbourhood and replay selection in memory for the rest of their original lifetime, at most one minute. A newer publication, account change or manual refresh prevents reuse. Profiles and deeper pages stay separate.
- **Rankings publish in one batch.** Each part holds up to 1,000 people. A page query selects the requested ranks and up to seven nearby places, joins the current account records and returns one row per place in one D1 round trip. Keeping each account separate bounds the row size even for older accounts with long histories. Readers ignore the optional `front` copy in older parts. The suffix of a part key is its original offset. After someone leaves, use the remaining counts to find ranks until the next rebuild.
- **Find a person by GitHub id.** The same batch publishes an index of the ten ranks in SQLite JSONB pages of up to 1,000 ranked accounts each, ordered by id. The primary key is the smallest id in the page. Leaving removes the entry and updates that key if needed. A stored rank identifies the original part until the next rebuild. If someone ahead left, look up the shifted position within that part and count the remaining places before it. Long following lists instead filter matching parts in rank order to avoid decoding the same part for each person. Append new rankings to `RANKINGS`. Changing the order of its existing slots or the part size requires a new `BOARD_FORMAT`.
- **Replace today without transferring the whole month.** When the local date and price revision still match, `recent.before` supplies the week and month through yesterday and `recent.yesterday` that day alone. The upload merges today across devices and replaces that date in the same guarded batch as the account update. Older summaries, a new device day, backfills, date changes, cleared days and a device already in tomorrow use the full calculation. A possible surge still checks earlier active days.
- **Yesterday is each person’s own last full day.** People in different time zones can be ranked on dates one apart, but nobody’s figures are still growing unless a device uploads late. The `yday_*` columns hold the day before `day_key`. Until the first upload of a new day, rankings read `day_*` instead, so midnight needs no write. Accounts that an earlier Worker left without them are counted again by the minute job. Like `day`, this ranking has no moves or history.
- **Unchanged uploads write nothing.** Each hour `chooseInterval()` projects one day of traffic from the change in upload counters since the previous sample, at three writes per changed upload. The first sample after UTC midnight or a change from a Worker without matching counters establishes a baseline and keeps the current interval. A removal can reduce the count, so a sample spanning a removal cannot shorten the interval. At 70% of `DAILY_WRITE_BUDGET` it doubles the interval, up to 80 minutes. Below 30% it halves the interval, down to five minutes. The default budget of 600,000 rows starts stretching the interval at a projected 140,000 changed uploads per day. This is a pacing estimate. It does not measure billing or cap public reads.
- **Compute the lifetime tool and model mix with account figures.** The upload and recount paths keep it in `recent.all` alongside the day, yesterday and the week. List reads use the top four tools and leading model saved in `recent.board` for each period. Until an older account updates, reads compute these fields from its summaries. Month selection uses the account's current local date, including a rollover before the next upload.
- **One account cannot fill the database.** `upload.js` caps its devices, stored size and uploads per hour, and `ACCOUNT_LIMITER` caps its sign-ins. The visitor limit counts an IPv6 /64 as one address.
- **Leaving edits the boards.** They store account ids. Deleting an account advances `removals` in a trigger, even before its first publication. Hiding an account advances it in the review transaction. A rebuild that was under way fails on the changed `removals` count and starts again. A maintainer-hidden account leaves only its numeric id, so it cannot rejoin to reset the decision.

The service needs the Workers Paid plan ($5 a month). On the free plan a run may use 10 ms of CPU, which a rebuild passes at a few hundred people and a long first upload passes at once. Cache hits count towards requests. [Workers spending limits](https://developers.cloudflare.com/workers/platform/spend-management/) apply to account-wide overages, exclude the subscription fee and can stop both requests and scheduled builds. Enforcement can lag usage.
