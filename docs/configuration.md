# Configuration

Choose the configuration method for your runtime.

- **Widget (GUI)** — everything the desktop app does, configured from the `⚙` settings panel. This is the only surface most people need.
- **Headless agent** — run `npm run agent -- setup` in a terminal. See the [agent guide](headless-agent.md#configure).
- **Environment variables or `.env`** — for unattended agents and the standalone hub.

The packaged widget skips the project `.env` file. When you run the widget from source, `.env` can supply first-run defaults. Saved widget settings take precedence. The agent and hub use **CLI flag → environment → project `.env` → saved agent settings (agent only) → built-in default**.

---

## Widget (GUI)

Click the `⚙` button in the bottom-right corner of the widget to open the settings panel. Sections appear in this order:

| Section | What it controls |
|---|---|
| **General** | Language (including Spanish), launch at login, app updates (optionally downloaded in the background), network proxy (covering AI Tool Limits, account requests, and desktop Hub sync to public endpoints — private-network Hubs on LAN/localhost/Tailscale connect directly), Discord Rich Presence, About — including an on-demand redacted diagnostic report to attach to an issue — and Advanced (open the raw `settings.json` for less-common options such as `allTimeSince`). |
| **Main** | View order, which Home modules appear (including Subscriptions) and their order, customizable header usage-range buttons (Day, Yesterday, Week, 7d, 30d, Month, Total), and the display currency (15 currencies: USD, AUD, BRL, CAD, CHF, CNY, EUR, GBP, HKD, INR, JPY, KRW, SGD, TRY, and TWD; daily auto rate or a manual override). |
| **Window** | Window behavior (float above other apps / normal / desktop-pinned), tray mode (macOS menu bar or Windows system tray, and what shows next to the icon), built-in or hand-built menu bar and floating-bubble layouts, Edge Dock and macOS Notch Panel, hiding the taskbar/Dock icon while keeping the widget on screen, and the global show/hide shortcut. |
| **Appearance** | Interface theme (Follow system, Light, Dark, Classic, or custom colors), per-vendor tool colors, glass appearance (Frosted Glass retains its opacity / depth controls; on macOS 26+, native Liquid Glass (Regular) and Liquid Glass (Clear) each remember their own backdrop tint, while macOS controls their blur and refraction; the Edge Dock and Notch Panel can follow the widget or pick their own style, using that style's saved tint), usage display options (including compact total tokens, compact detail tokens with click-to-toggle temporary exact counts via `detailTokensUseCompactUnits`, compact token units, and live token rate), and separate interface and display fonts. |
| **Collection** | Tracked tools — searchable, with hide / pin / drag-reorder for the main list, per-tool source health, re-scan, and custom scan paths for sessions kept outside the defaults — collection cadence, **Preserve deleted session usage**, model aliases, custom pricing, data export, and — on Windows — the built-in WSL scan toggle. |
| **AI Tool Limits** | Which providers to enable, their credentials and sign-in options, multiple accounts per provider (including switching the active local Codex account), session / daily / weekly / billing / credit windows (with a per-provider **Visible usage items** checklist that hides any of them from the Limits page, the Edge Dock card and the Home module), and how often to refresh (a fixed interval, or adaptive to how fast a quota is being consumed). The provider list is searchable. |
| **Subscriptions** | Manage recurring AI plans, multi-period plan histories, custom services, credited top-ups, optional account bindings, and notes — surfaced in the dedicated widget **Subscriptions** view (with Month/Year/All spending ranges, API value & payback multiples, share bar, renewal timeline, and bottom-sheet editor), the Home **Subscriptions** module, and the **Dashboard → Subscriptions** tab (with monthly/YTD/lifetime spend KPIs, current-year and current-month API value comparisons, stacked spend history, interactive billing calendar, 30-day upcoming renewals, and slide-over drawer editor), plus quick plan-label hover tooltips. Entered by hand and edited in place; nothing is fetched from any provider. With a Hub or iCloud Drive configured, records sync across devices (v2 subscription records); otherwise they stay in this device's `settings.json`. |
| **Multi-device Sync** | **Local only** (no hub), **Connect to a hub** (save and switch between multiple Hub URL + secret profiles, with a Hub + device map and optional Additional sync for session titles, model aliases, and custom pricing), **Host hub on this device** (run a hub locally; the panel lists reachable LAN / Tailscale / ZeroTier addresses), or **iCloud Drive** on macOS (opt-in, same Apple ID, no Token Monitor server). |

Currency selection is independent of the interface language. Currency menus keep USD first, followed by the other currency codes in alphabetical order. Subscription and top-up forms require whole amounts for JPY and KRW. Amounts entered in the other supported currencies are rounded to two decimal places when saved.

Under **Appearance → Interface Theme**, **Follow system** works on macOS, Windows and Linux with any window background. It uses Light in light mode and Dark in dark mode. Customize a color or apply a theme code to edit the current mode. Each mode remembers its own colors. Choose a built-in theme to use it independently of system appearance. Light and Dark use neutral white and near-black backgrounds with monochrome accents and the default chart blue, and share the glass controls of the other themes. Upgrading preserves saved colors, including those of retired presets, which then appear as a custom theme, and applying a plugin theme that sets interface colors switches to the manual theme.

On supported macOS versions, Clear keeps its sharp glass appearance when focus changes and uses a dark tint to reduce the pale wash and keep text legible. Regular glass uses the active theme background as its tint and keeps it consistent between focused windows and nonactivating Dock/Notch panels; untinted Regular retains its existing appearance. Glass opacity, depth, and native tint sliders preview on the floating surfaces while dragging, using each surface's selected glass style; values are saved on release.

On Windows, switching Acrylic / Accent Blur / Mica / Mica Alt, System / Transparent, or the Edge Dock material preserves the open interface. Mica and Mica Alt require Windows 11 22H2 or later (older builds use the existing Acrylic path while retaining the selected preference); they use an opaque, wallpaper-tinted background rather than showing the windows behind the widget. Mica Alt has stronger wallpaper tinting. The widget and quota-history windows use the selected style; the Dashboard keeps Acrylic, and the Edge Dock uses its separate material setting. Collapsing and expanding the floating bubble also keeps the same page, including its current view and unfinished input.

Opening an already-open Dashboard brings its existing window forward without reloading or resetting its selected view. Restoring it refreshes history in place; its first opening still waits for the initial data before showing.

Notch Panel is an opt-in macOS surface. Enable it under **Window → Notch Panel**; select its row to open its settings. Display settings keep a compact overview with independent enable switches; the detail page has quick tabs for Edge Dock, Notch Panel, Floating Bubble and Tray, with Content, Behavior and Appearance tabs for Edge Dock and Notch. Floating Bubble and Tray show all settings together in separated groups without category tabs. Full-screen summary hiding is under Behavior. Switching pages does not enable a surface or save preferences. Disabled surfaces remain configurable, while actions that require a tray icon remain unavailable until it is enabled. Returning to the overview restores its scroll position. It is off by default. Turning it off stops its windows, polling and rate tracking without clearing its saved preferences.

Drag the Edge Dock away from either screen edge to leave it floating as a rounded capsule. A floating rail stays visible, remembers its position on its display, and opens details toward the available space. Drag it close to the left or right edge to dock it again and restore the selected visibility behavior. Selecting a screen edge in Settings or the tray menu also returns it to that edge.

For a Third-party APIs item in Edge Dock, **Lowest remaining** automatically chooses the quota headline, or the lowest eligible balance in the first balance-only account's currency when no metered headline is available. **Specific account** fixes the rail headline to the chosen account while keeping other checked accounts in the hover card. If that account is unavailable, removed or unchecked, the rail shows `--` rather than switching to a sibling. The account choice and **Accounts shown** checkboxes are independent; checking an account includes it in the card, not necessarily in the headline.

The Notch and Edge Dock previews use the same HTML, styles, shape helpers and content renderers as the live surfaces with local sample data. Both initially show their expanded state. The Notch offers collapsed and expanded previews within a stable-height, top-aligned area; Edge Dock shows only its expanded rail. They are scaled previews on a representative display, not a pixel-for-pixel reproduction of the current monitor; native glass and material effects may differ. Tray and floating-bubble previews use their existing content drawing path with current data. The floating bubble is centered to indicate its draggable placement. Tray previews use the menu bar on macOS and the default bottom taskbar on Windows; Linux shows the icon without assuming a desktop panel position. The overview respects the selected Edge Dock side and only offers surfaces supported by the current platform. Previewing does not start native surface controllers, refresh providers or collect usage.

The open panel has four pages: Home shows today's usage, current activity and the last seven days; Limits gives every visible account its own column with its plan, leads each with the account's compact windows (Codex's own windows; for Antigravity, one window from each of its two tightest model groups, kept in model-group order; for other providers, shortest cycle first), fits up to four windows in a column by drawing them tighter, shows a grant measured against an allowance as its percentage (bare balances keep their amount), and scrolls sideways a page of three columns at a time by trackpad swipe or scroll wheel; Sessions separates active work from recent sessions, with independently scrollable lists and context/cache readings; both lists retain the shared session order and preserve their scroll positions across updates; Breakdown shows tool and model shares side by side, with totals on the left and the Today/Month switch on the right. Each breakdown column keeps up to four rows, merging smaller entries into Other when needed. These pages have a fixed height and their own layout. Context readings follow the main App's Used/Remaining preference. The horizontal provider strip in Notch settings controls which limits appear and their order; usage pages are always available. The collapsed summary defaults to **Session activity only**; it can also adapt automatically, follow the tray, or use a custom layout. Automatic mode prioritizes running or waiting sessions, then critical quotas, then today's usage. **Session activity only** shows running or waiting sessions and hides the collapsed summary when idle; it never switches to quota or usage figures. The header TPS follows the App’s live-rate timing: after 8 seconds without a new sample, the last reading becomes dimmed; it becomes unavailable after 3 minutes. **Highlight low limits in colour** is off by default and independent of the Edge Dock setting. Saved current summary choices are retained; settings without a current summary choice use the new default.

Usage costs follow Edge Dock: a known cost subtotal stays visible when some tokens are unpriced, with an info tooltip identifying the excluded usage. When unpriced usage has no positive known cost, the reading is `—`; fully priced zero usage still displays zero. The same rule applies to Home, inspected days, the seven-day total and Breakdown.

Notch Panel defaults to following the main window's glass style, with Pure black available as an explicit choice. An attached notch keeps its camera band solid black and fades down into the selected material as it opens. Below the fixed physical camera band, the black extension, transition and lower glass region share one proportional profile based on the current rendered content height. Screen-height limits, zoom and animation therefore preserve the same balance without scaling the camera band or applying zoom twice. A light dark scrim remains over the lower material, with a highlight along the bottom edge. The attached panel uses this scrim as its single tint layer instead of adding the main window’s native tint again; capsules retain the configured native tint. The resting and grown entries stay black. The attached panel keeps dark material and light text even with a light widget theme. Capsules retain the widget's palette without the camera-band fade.

Notch Panel's **Grow** hover mode enlarges the entry together with its left and right summary contents, keeping the physical camera gap fixed; a press on the entry opens the panel, while clicks on the rest of its transparent area pass through. **Swipe gestures** (More options, on by default) enables horizontal paging in either hover mode: left goes back, right goes forward, one page per gesture with no wrapping. In the Limits content area, account pages take priority; at an edge, the next outward swipe changes the main page. In Grow mode, swipe down on the notch to open the panel and up on its top row to close it; swipe up again to hide the collapsed summary, and down to bring it back. Turning the switch off also brings it back. Progressive blur stays transparent whenever a new mask cannot be applied, and becomes visible again only after a successful retry.

iCloud Drive sync is available only to the macOS widget. It stores per-device usage snapshots and per-writer subscription snapshots under `iCloud Drive/Token Monitor/sync-v1/`; updates are eventually consistent. Provider credentials and raw provider responses are excluded. If iCloud Drive is not available, the widget reports that state and retains its last-good aggregate.

After the first device snapshot, the widget sends only the latest queued snapshot at most once per minute. Local usage and quota displays continue to update as data arrives. This cadence is independent of the Hub upload frequency setting. Older widgets can still read synced usage and History. Update the Macs that publish and display fixed ranges to see exact cross-device session and project details with the new page format.

Under **Multi-device Sync → Additional sync**, Node Hub and Worker connections offer default-off session titles, model aliases/grouping and custom pricing. Basic usage and cost remain part of normal sync. Titles require server permission plus a destination-specific confirmation on the sending device; hosting a Hub exposes a separate receiver-permission checkbox. Changing the saved connection, its credentials or the device ID clears the optional selections. Disabling titles requests removal from the active server store and shows pending cleanup until it succeeds.

When first enabling aliases or prices, choose the current server settings or publish this device's settings if they differ. Future edits share a server revision; a conflict asks you to reload instead of silently overwriting another device. Devices that leave an option off keep their own local settings. An older server without these endpoints continues basic sync and disables optional controls. See [privacy](privacy.md) and the [sync API](API.md#get-apisynccontent).

Under **Host hub on this device → HTTPS reverse proxy**, saving the HTTPS origin of a same-machine reverse proxy (forwarding requests and `/api/stats/stream` to `http://127.0.0.1:<Hub port>`) restarts the embedded Hub on loopback and lists only that HTTPS address for pairing. Keep proxy access restricted to the host during setup; if the Hub secret was previously used over LAN HTTP, regenerate it once the Hub is on loopback and verify locally that the old secret is rejected and the new secret works before allowing other devices through the proxy. Before downgrading to a version without HTTPS pairing, switch out of Host mode or block inbound traffic to the Hub port with your firewall, because older versions listen on all IPv4 interfaces in Host mode even when an HTTPS address is saved.

In the **Projects** view, expand a project to reveal the **Tools / Models** toggle at the bottom right. It changes both the project bars and expanded breakdown, and hides when all projects are collapsed. **Tools** is the default; the choice is saved locally as `projectBreakdownMode` (`tool` or `model`) and is independent of the Tools view’s **Tokens / Models** choice. Model display aliases are respected; usage without model attribution appears as **Unknown model**. Project token and cost totals stay the same.

The `⇧` button in the title bar cycles the window behavior.

### Why can my Codex quota drop while usage stays at zero?

Token Monitor checks account limits separately from local token counts. Cloud tasks can use quota without leaving a session log on this device. For local Work tasks without a session log, expand **Settings → Collection → Codex** and check both switches.

- **Collect local Codex Work usage** is off by default. It records usage from eligible active tasks while Token Monitor is connected. It cannot recover earlier usage or fill gaps after a disconnect.
- **Show local Codex Work usage** is on by default. It includes this device’s recorded Work and cloud usage in totals. It never starts collection or deletes saved usage.
- **Collect Codex cloud usage** is off by default. It records cloud tasks started from this computer’s ChatGPT app while they run. Tasks started on the web or another device are not counted on any device.

Token Monitor still counts regular Codex session logs as usual. Even with both switches on, the first reading sets a baseline, so a short task can finish before any usage is recorded. See [local Work coverage](providers/codex.md#dots-local-execution) for details.

---

## Headless agent & hub (`.env`)

For unattended configuration, use a `.env` file in the project root (copy it from `.env.example`):

```env
TOKEN_MONITOR_HUB_URL=               # required in sync mode — Worker URL or http://<lan-ip>:17321
TOKEN_MONITOR_SECRET=                # shared secret; must match the hub
TOKEN_MONITOR_APNS_KEY_ID=           # optional ActivityKit APNs key id
TOKEN_MONITOR_APNS_TEAM_ID=          # optional Apple Developer team id
TOKEN_MONITOR_APNS_PRIVATE_KEY_FILE= # optional path to the APNs .p8 key
TOKEN_MONITOR_APNS_PRIVATE_KEY=      # optional inline APNs .p8 key
TOKEN_MONITOR_APNS_BUNDLE_ID=com.javis.tokenmonitor.ios
TOKEN_MONITOR_APNS_ENVIRONMENT=production # production or sandbox
TOKEN_MONITOR_DEVICE_ID=             # optional — defaults to the hostname
TOKEN_MONITOR_DATA_FILE=             # standalone Hub only — defaults to data/devices.sqlite
TOKEN_MONITOR_PERSIST_INTERVAL_MS=   # Node Hub only — 0/default saves each upload; 300000 batches for 5min
TOKEN_MONITOR_SYNC_UPLOAD_INTERVAL_MS= # optional — 0/live, 600000/10min, 1200000/20min, 1800000/30min
TOKEN_MONITOR_CLIENTS=               # optional — defaults to all supported tools; empty disables tracking
TOKEN_MONITOR_PROJECTS_ENABLED=      # optional — defaults on; 0 stops collecting project metadata
TOKEN_MONITOR_HISTORY_ENABLED=       # optional — defaults on; 0 skips trend history
TOKEN_MONITOR_SESSION_USAGE_ARCHIVE_ENABLED= # optional — defaults on; 0 stops archiving deleted-session usage
TOKEN_MONITOR_LIMITS_ENABLED=        # optional — defaults on; 0 skips CLI probing
TOKEN_MONITOR_LIMIT_PROVIDERS=       # optional — omit for all supported providers; empty probes none
TOKEN_MONITOR_LIMITS_REFRESH_MODE=   # optional — fixed (default) or adaptive
TOKEN_MONITOR_LIMITS_REFRESH_MS=     # optional — interval for fixed mode; defaults to 300000
# WorkBuddy: the desktop widget auto-detects the signed-in local app when the
# provider is enabled.
# The following are an advanced/headless-agent fallback, not normal widget setup.
# Desktop Local App monitoring is available on macOS and Windows; Linux Local
# App monitoring is unsupported. Desktop users do
# not copy a token, and Token Monitor does not store the WorkBuddy app credential.
TOKEN_MONITOR_WORKBUDDY_ACCESS_TOKEN= # headless only — explicit billing-session token
TOKEN_MONITOR_WORKBUDDY_USER_ID=      # headless only — WorkBuddy user ID
TOKEN_MONITOR_WORKBUDDY_ENTERPRISE_ID= # headless only — selects enterprise billing
TOKEN_MONITOR_WORKBUDDY_DOMAIN=      # headless only — X-Domain metadata
TOKEN_MONITOR_WORKBUDDY_DEPARTMENT_INFO= # headless only — enterprise metadata
TOKEN_MONITOR_WORKBUDDY_LOCALE=       # headless only — en or zh
```

Provider credentials (Grok, DeepSeek, Minimax, Copilot, GLM / GLM Team, Volcengine, Qoder, Command Code, WorkBuddy, Ollama, Kimi, Alibaba Token Plan, …) and proxy settings live in the same file. **`.env.example` is the complete, authoritative list** — start from it rather than copying keys by hand, since it stays in sync with the code. The desktop widget automatically reads the session owned by the local WorkBuddy app when that provider is enabled; the WorkBuddy token fields above remain only for headless/CLI deployments.

WorkBuddy follows the same provider switch as other auto-detected integrations on macOS and Windows; Linux local-app monitoring is unsupported. Desktop users do not copy a token, and the WorkBuddy token fields above apply only to the headless agent/CLI.

**Hub storage.** Desktop Host stores `hub-devices.sqlite` in the app data directory. Standalone defaults to `data/devices.sqlite`. Keep the directory on a local writable filesystem, including the SQLite WAL and shared-memory files. Run one Hub per database. Stop the Hub before copying the database for backup, or use SQLite's online backup support.

On first use, the default locations import the adjacent `hub-devices.json` or `devices.json`. Stop the old Hub before upgrading. The Hub verifies the imported state in a transaction, writes a rollback copy with session titles removed and title sharing disabled (`*.json.bak`), then removes the old JSON file. Invalid snapshots or conflicting stores stop startup. To roll back, stop the Hub, keep a copy of the database and its sidecars, and restore the backup under the original JSON name for the older version. This restores only the migration-time state. Do not alternate versions against the same directory.

For a custom standalone path, use `--dataFile` or `TOKEN_MONITOR_DATA_FILE`. Paths ending in `.sqlite` use SQLite; other paths retain JSON snapshot saves for existing file readers and installations that cannot use WAL. A custom SQLite location starts empty unless it already contains a Hub database. To migrate a custom JSON snapshot, stop the Hub, copy it to an unused default `data/devices.json` location and start without the path override.

The standalone Node Hub accepts `--persistIntervalMs` or `TOKEN_MONITOR_PERSIST_INTERVAL_MS`. Values must be finite numbers from `0` through `2147483647` milliseconds; invalid values fail startup. The CLI flag requires a nonblank value, such as `--persistIntervalMs=300000`; a missing value fails startup even when the environment variable is valid. Leave it at `0` to commit each upload before acknowledging it. A positive value, such as `300000`, batches usage changes at a fixed deadline after the first pending upload; continuous uploads do not reset it. API/SSE reads still update immediately. A failed timer save is logged and keeps the latest records pending for the next upload batch or normal shutdown. File-based readers can lag by the interval while writes succeed, and abrupt termination can lose updates accepted since the last save. Device deletion, subscription edits, shared settings and title policy changes save immediately.

On SIGINT/SIGTERM, the Node Hub saves pending usage before waiting for already-admitted uploads, rejects new requests, ends SSE streams, and saves again after draining. Remaining HTTP connections are force-closed after a five-second drain target; a busy event loop can delay this timer. A failed final save is reported with a nonzero exit code. SIGKILL and crashes cannot run this shutdown path.

### iOS Live Activity remote updates

Enable Live Activity in the iOS app. With the app open, a fresh reading with a running or waiting session starts an activity locally, even if an APNs push fails. The authenticated Hub can also [start, update and end activities](API.md#post-apilive-activitiesregister-start) while the app is suspended. iOS registers a push-to-start token and a separate update token for each activity. Start alerts omit names. Session and project names go through APNs only when the user enables them.

For remote delivery, the Hub operator sets `TOKEN_MONITOR_APNS_KEY_ID`, `TOKEN_MONITOR_APNS_TEAM_ID` and either `TOKEN_MONITOR_APNS_PRIVATE_KEY_FILE` or `TOKEN_MONITOR_APNS_PRIVATE_KEY`. Keep the private key on the Hub. The bundle ID and credentials must match the signed iOS app. Use `sandbox` for development and `production` for distribution. The health flag `liveActivityPushEnabled` and registration flag `pushEnabled` report configuration. Confirm delivery on a signed device.

The Hub pushes changes to visible sessions and a low-priority heartbeat after four minutes without changes to a fresh, complete activity. A confirmed idle reading ends the activity and allows the next automatic start. APNs delivery is best-effort. Each request times out after 10 seconds. The next registration or data update can retry failed deliveries. The Hub removes invalid tokens.

The Node Hub persists Live Activity registrations, including ActivityKit push tokens and activity IDs, alongside device records in its configured data file (`data/devices.sqlite` by default). Treat this file and its backups as sensitive; remove the `liveActivities` registrations from any copy shared publicly for diagnostics.

### One-shot agent

Collect once and exit (useful for cron / launchd):

```bash
npm run agent -- --clients=claude,codex,opencode --once
```
