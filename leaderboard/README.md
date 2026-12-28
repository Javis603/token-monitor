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

From the repository root, run `node scripts/benchmark-leaderboard.js` to rebuild all eight rankings for 10,000, 40,000, 50,000 and 100,000 synthetic accounts. Pass counts as arguments to try other sizes. The script checks part sizes against [D1's row limit](https://developers.cloudflare.com/d1/platform/limits/), rank index page sizes, daily rank coverage and pages across part boundaries. It reports rebuilds with unchanged scores, local row changes and reads for a profile, a neighbourhood and lists of 20 and 200 follows. Timings are for local, uncached requests with in-memory SQLite. They do not measure edge latency or enforce Worker CPU and memory limits.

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

### Ranking format changes and rollback

Change `BOARD_FORMAT` whenever a reader would misinterpret a previous publication. The minute job rebuilds all rankings and the personal rank index from account figures and stamps `meta.board_format` in the same D1 batch. While the stored format differs, ranking requests return an uncached 503 with a 60-second retry delay. The deploy check waits for the new format. If it fails, check the scheduled job and D1 errors before retrying.

The **Deploy leaderboard** and **Pages** workflows run independently. Stage changes that require new response fields in two merges.

1. Merge the Worker changes first and wait for **Deploy leaderboard** to succeed.
2. Check the deployed service. Confirm that `/v1/people?ids=<id>&refresh=1` includes `version` and that `/v1/board?near=<unranked-id>&refresh=1` returns `404 not_ranked` with `version`, `builtAt` and `people`.
3. Merge the website and renderer changes, then release the App. If shipping in one merge, configure required approval for the `github-pages` environment before merging and approve the deployment only after step 2.

Keep these fields when rolling back the Worker. Older responses cannot confirm a missing rank for a specific publication, so the App offers Retry and the website leaves the rank unresolved until a compatible Worker is restored.

Only roll back the Worker within the same format. `wrangler rollback` leaves D1 as it is. A single-row reader cannot serve numbered parts, and its next build can exceed D1's row limit. If an incompatible Worker ran, deploy the current code and wait for the next successful publication. Verify the `X-Board-Format` header on a fresh `/v1/board` request. Previously cached responses can take a minute to expire. Leave accounts, usage and trend history intact.

Apps in use keep the service address they were released with, `SERVICE_URL` in `src/electron/leaderboard/index.mts`. To change it, add the new one to `routes` and leave the old one there until those Apps are gone.

The website shows the ranking once the repository itself, not only that environment, has the variable `TOKEN_MONITOR_LEADERBOARD_URL` and the Pages workflow runs again. Without it the site is built without the page.

## Review

The checks in `src/review.js` hold back accounts with unusual usage. Open `<service address>/review` and sign in with the GitHub account in `MAINTAINER_ID`: it lists who is waiting, and each account's page shows the reasons, the daily usage and the buttons to approve or hide. Search by GitHub username. If more than one account has used the same name, choose by GitHub ID. Review links and actions use that ID.

The surge check and the review page compare each day with the median of up to 30 previous days with positive token usage. At least seven such days are required. A surge must exceed both 5 billion tokens and 20 times that median. The page uses the latest records, which may include corrections made after the review began.

Approving clears the reasons on the page. A new unusual day can hold the account again, and so can an approved one that doubles.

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
| `POST /v1/usage` | App, upload key | Send changed days |
| `GET, PATCH, DELETE /v1/me` | App, upload key | Status, live setting, devices to leave out or include, a new `source` for this device, leave |
| `GET /account` | Browser | Sign out devices or erase data without the App |
| `GET /review`, `GET, POST /review/:id` | Browser, maintainer | Accounts held back, one account's days, `approve` or `hide` |
| `GET /v1/board?period=&sort=&offset=&near=` | Anyone | Ranking, 50 a page. Set `near` to a GitHub ID to center the results on that account. Only combine pages with the same `version`. A `404 not_ranked` response includes the `version`, `builtAt` and `people` of the ranking checked. `period` is `day`, `week`, `month` or `all` |
| `GET /v1/profiles/:id`, `GET /v1/people?ids=`, `GET /v1/search?q=` | Anyone | Profile by GitHub ID, followed people with board totals and ranking `version` (up to 200 distinct IDs, otherwise HTTP 400), name search |
| `GET /token-monitor/u/:login` | Anyone | Website origin only. HTML and social metadata for a unique public GitHub login, ignoring case |
| `GET /token-monitor/u/:login/:id.png` | Anyone | Website origin only. Social preview for a unique public login matching the GitHub ID |
| `GET /github/:id` | Anyone | Redirect older Apps to the saved GitHub login of a public profile, or return 404 |
| `GET /v1/tools`, `GET /v1/models` | Anyone | Totals by tool and model, rebuilt every five minutes |
| `GET /v1/model-names` | App | Public model names. The App never uploads any other name |

`HEAD` is answered wherever `GET` is, and `OPTIONS` everywhere, for browsers on another site. Any other method gets `405` and an `Allow` header.

Website links use `/token-monitor/u/<GitHub login>`. A direct visit resolves the login recorded at sign-in, so a renamed account’s old link may stop working or point to a new owner. Ambiguous names return 404. External GitHub links open the displayed username directly. It updates when the person signs in to the App again, so a link can be stale after a rename. In-app navigation, follows, nearby rankings and moderation use GitHub IDs. Rank history and best rank are available only for the month and all-time rankings.

An upload is `{ offset, sources: [{ id, allTime?, days: [{ date, tools, models }] }] }`. `offset` is minutes east of UTC and `id` is a 32-digit hash, never a device name. Row layouts are at the top of `src/usage.js`.

## App side

The widget and Dashboard each keep their own device choices while the join page is open. Before opening GitHub and again before exchanging the sign-in code, the App checks the device list in the window where the person clicked Join. A change refreshes the preview and requires another click. If an excluded device stops syncing, it stays excluded when it returns, even after sign-in. New devices are included by default. Cancelling or timing out ends either check without waiting for the Hub to respond.

Joining shares all available history for the selected devices. Both the join page and **What is uploaded** show the date range, number of distinct days with usage, total tokens and cost. The daily breakdown opens on today when available, otherwise the newest included day. Picking another date changes the breakdown and sample JSON locally. It leaves the sharing choices and upload schedule alone. The App uses the same redacted daily rows for the example and the upload, which can batch multiple days and omit unchanged ones.

`src/electron/renderer/leaderboardView.js` draws the page in both the widget and the Dashboard, which uses its `wide` layout. `src/electron/leaderboard/` signs in, decides when to upload, signs out and leaves. The upload key is in the App's credential store. `userData/leaderboard.json` remembers what was sent, so only changed days go out. Usage changes trigger an upload, never a timer alone, and never sooner than the interval the service last returned or the slower pace the person chose. A device included again and the rest of a long history do not wait for that pace. Opening the page may send as early as a minute after the last upload, unless the service has stretched its interval. The App marks days as pending before sending them so it can retry if the reply is lost.

## Rules worth keeping

- **Uploads replace, never add.** A day belongs to one account, source device and date. Totals are recomputed from stored days, so a repeated or late upload cannot drift.
- **A signed-in device speaks for itself.** Copies of its usage relayed by another device are ignored. `/v1/me` and `/v1/usage` list the devices this goes for as `signedIn`, so the Apps do not send for them. Once one signs out, another device sends all its days again, as the service may hold other ones by then.
- **A key counts from its first use.** The answer that carries it can get lost. Until the App has used it, `keys.choice` holds what was chosen while signing in, no usage is deleted and the key this device had before still works. If it had none, other devices can still send for it.
- **A device left out is left out of the account.** `accounts.left_out` lists them. Its days go, it is signed out and copies relayed by any other device are ignored, until one of them includes it again or it signs in itself. Each App keeps a copy of the list and follows the one that `/v1/me` and `/v1/usage` answer with.
- **A device follows its Device ID.** Its source is a hash of that ID, by which the other devices know it too. After a change the App gives its key the new source. The stored days move along, and the old one is left out, so that a late copy does not count twice.
- **Account-wide tools take the largest copy.** Every device reports the same Cursor account. Two Cursor accounts on two devices are therefore under-counted.
- **Cost is what the App reported.** Only the App sees each request, and long requests, faster service and longer caches are dearer. Priced from a day's totals instead, the same usage would change its cost when its token types arrive by sync. The model's dearest public prices are the limit, see `modelCost()`, because the App allows custom prices. Without a reported cost the plain public price applies.
- **Old days of a synced device lose their token types.** Device sync carries them for 30 days. Such a day never replaces a fuller copy of the same usage. Its upload then carries `allTime`, the types of its whole history, for the personal page. Signing in on that device sends the full days.
- **Model names that may be private never leave the computer.** A name is public when it has a public price, or when it is in `TOOL_MODELS`: the few a tool gives by itself to a model without a price, such as Devin's SWE models. Never add a name there that a person can choose. Tools also log internal names such as `gemini-4-neon-control`. The App asks its tokscale which model that is and uploads the public name, so nobody keeps a list of such names here. Tokscale can guess wrong from a name alone, so the App keeps a match only when its price gives the cost the App already shows. Otherwise the model is sent as `other` with the App's cost, which also covers a new model until the daily price list has it.
- **`accounts.rev` guards every usage write.** A concurrent upload, sign-in or review decision makes the batch fail and retry from fresh data. So does signing out, which then refuses the upload.
- **Public reads come from Workers Cache.** The cache serves ordinary repeat requests and joins simultaneous misses into one run. Opening a view or returning to it uses the shared URL. A visible people ranking checks for removals at each publication deadline, starting on first open and continuing even when the version stays the same. The remaining HTTP lifetime (`max-age` minus `Age`, in seconds) also caps the deadline from dispatch. If the deadline passed in transit, the check runs on receipt. The next check is due at most one minute from dispatch, even if the build timestamp falls between dispatch and receipt. An already overdue uncached build uses the full minute. If the Worker marks a ranking cacheable but its build time is in the future or already a minute old at dispatch, the clients validate it with `refresh=1` to account for clock skew. Checks wait for the ranking to become visible and pagination to finish, even below the first page. Website list reads have a 15-second timeout including response bodies, version retries and page replay. Callers sharing a Nearby request keep separate deadlines. The last caller to time out cancels the request, and cache freshness starts at the original dispatch. A failed check retries once after five seconds, then once a minute while visible. Displayed rows can remain out of date until a read succeeds. Manual refreshes and recovery from inconsistent results use `refresh=1` and return `no-store`. Rankings expire at the earlier of the next expected publication and the one-minute removal deadline, without serving stale results. Other answers are fresh for up to 30 seconds. Background revalidation and [serving stale data on Worker errors](https://developers.cloudflare.com/workers/cache/debugging/#cf-cache-status-stale-appears-unexpectedly) share the remaining time, up to another 30 seconds. Explicitly set `stale-if-error` even when zero. Count the read time and both cache windows within the [one minute promised on leaving](../docs/privacy.md#community-leaderboard), even if purging the `public` tag fails. The cache key ignores headers, so a public answer must never depend on who asks.
- **Pages share a ranking version.** The publication batch and every removal increment `meta.board_version`. Read it in the same snapshot as the ranking. `builtAt` only dates the build and stays unchanged on removal. The App and website count the freshness of a ranking, including a following list, from its `builtAt` time. They use the first page for the reader’s rank and gap when present. Only a full neighbourhood can also supply the Nearby tab. Otherwise the public rows can appear before the reader’s separate rank arrives. They retry a version rollback without the cache. An overdue build can already reflect a removal, so the clients display it immediately and allow another check after five seconds. When the version changes during pagination or an expiry check, the clients rebuild the loaded list with up to four additional pages. The website also does this when a newer Nearby result arrives mid-list. The corrected first page appears immediately, with placeholders for the remaining rows. Replay has 15 seconds from the initial dispatch on both clients. Deeper lists, unavailable pages, timeouts or a second version change restart from the corrected first page.
- **Refresh intervals.** The minute job publishes people rankings every minute and includes tool and model totals every five minutes. An upload does not publish a new ranking. The App waits for the next expected build before checking again while the page is visible and the reader is near the top. The widget and Dashboard batch identical ordinary public reads until dispatch. While a ranking request is in flight, a later window requesting the same URL uses `refresh=1` to avoid joining the outstanding cache fill. If a list request is already running, the App queues one forced refresh for that selection. A newer ranking discovered during a separate rank lookup replaces the old pages, even when the first page and total count look unchanged. The website uses each list's build time and interval, including the tool bar above the rankings. If the summary scan fails, rankings still update and the next minute retries the totals. The service adjusts upload pacing at most once an hour.
- **Rankings publish in one batch.** Each part holds up to 5,000 people to stay below D1’s 2 MB per row. The daily rank updates use the same bound per SQL parameter. Pages read counts and totals across the ranking and fetch only the parts they need. The suffix of a part key is its original offset. After someone leaves, use the remaining counts to find ranks until the next rebuild.
- **Find a person by GitHub id.** The same batch publishes an index of the eight ranks in SQLite JSONB pages of up to 5,000 ranked accounts each, ordered by id. The primary key is the smallest id in the page. Leaving removes the entry and updates that key if needed. A stored rank identifies the original part until the next rebuild. If someone ahead left, look up the shifted position within that part and count the remaining places before it. Long following lists instead filter matching parts in rank order to avoid decoding the same part for each person. Changing the slot order in `rankSlot()` or the part size requires a new `BOARD_FORMAT`.
- **Unchanged uploads write nothing.** `chooseInterval()` stretches the upload interval as `DAILY_WRITE_BUDGET` gets close. That budget is set by requests, not rows: the plan's 10 million a month are shared by every Worker in the account, so this one slows down early.
- **One account cannot fill the database.** `upload.js` caps its devices, stored size and uploads per hour, and `ACCOUNT_LIMITER` caps its sign-ins. The visitor limit counts an IPv6 /64 as one address.
- **Leaving edits the boards.** They store account ids. Deleting an account advances `removals` in a trigger, even before its first publication. Hiding an account advances it in the review transaction. A rebuild that was under way fails on the changed `removals` count and starts again. A maintainer-hidden account leaves only its numeric id, so it cannot rejoin to reset the decision.

The service needs the Workers Paid plan ($5 a month). On the free plan a run may use 10 ms of CPU, which a rebuild passes at a few hundred people and a long first upload passes at once. Set a spending alert or limit under **Billing > Spend Management**: requests beyond the included amount are billed, also when they come from the cache.
