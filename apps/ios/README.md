# Token Monitor for iOS

The iOS app is a read-only SwiftUI client for an existing Token Monitor Hub. It does not run collectors or store provider credentials.

## Status and source builds

The source is available here under the repository's [MIT license](../../LICENSE). It is an experimental companion app: repository inclusion and green CI do not mean an App Store or TestFlight build is available. Desktop installers do not include the iOS app. See [RELEASING.md](RELEASING.md) for distribution preparation and the remaining device, signing and Widget API checks.

## Requirements

- Xcode 26 or later
- iOS 26 or later
- Swift 6.2 (included with Xcode 26)

## Run locally

1. Clone the repository and open `apps/ios/TokenMonitor.xcodeproj` in Xcode. Use the shared **TokenMonitor** scheme. The iOS project has no third-party package dependencies and does not need `npm install` to build.
2. Choose an installed iPhone Simulator with iOS 26 or later and run. For reproducible preview data, add `--sample-data` to the Debug scheme's launch arguments; remove it to use your Hub.
3. For a physical device, select your own signing team for both the app and Widget extension. If the checked-in bundle IDs/App Group are unavailable to that team, use matching identifiers and update both entitlements plus `SharedSnapshotStore.appGroupIdentifier` (in `Shared/SharedSnapshotStore.swift`). Enable the matching App Group on both targets and Push Notifications on the app. Keep signing material outside Git.
4. In Settings → Hub, enter your Hub URL and shared secret. Start a Hub using the root [setup guide](../../README.md#multi-device-sync); a device must be able to reach it over HTTPS or the local network. `localhost` on an iPhone refers to that iPhone, not the Mac. iCloud Drive sync is not an iOS Hub endpoint.

The app does not collect usage by itself: run Token Monitor Desktop or the headless agent on the machines running your tools. Remote Live Activity updates additionally require Hub APNs configuration; ordinary foreground usage/limits and cached widgets do not.

## Screenshots

Debug sample data on an iPhone Simulator; the readings are illustrative. These are repository previews, not App Store screenshots or physical-device acceptance evidence.

<p>
  <img src="docs/screenshots/overview.png" width="280" alt="Overview with the sample token total, cost and AI Limits">
  <img src="docs/screenshots/limits.png" width="280" alt="AI Limits showing sample provider quota windows and plan labels">
  <img src="docs/screenshots/insights.png" width="280" alt="Insights with Live Flow linking sample devices, projects and sessions">
</p>

## Architecture

The Xcode project uses synchronized folders: a file added to a folder below joins that folder's target without a project edit.

| Folder | Contents |
| --- | --- |
| `TokenMonitor/App` | Entry point, tabs, `AppRoute` navigation, Debug launch options and sample data |
| `TokenMonitor/Core` | `Models` (defensive decoders for the Hub wire contract), `Networking` (REST and Server-Sent Events), `Security` (Keychain), `State`, `Formatting`, and `Presentation` (view-independent rules such as session grouping and chart bars) |
| `TokenMonitor/DesignSystem` | Shared components described in [DESIGN.md](DESIGN.md) |
| `TokenMonitor/Features` | One folder per tab |
| `Shared` | Code, strings and artwork compiled into both the app and the widget extension |
| `Shared/Vendors`, `Shared/VendorMarks.xcassets` | Tool and provider names, order, colors, model rules and marks |
| `Widgets` | Home Screen and Lock Screen widgets, Live Activity and Dynamic Island |

The vendor catalog is generated from the desktop catalogs. After adding a tool, provider or icon on desktop, run `npm run sync:ios` from the repository root; a repository test fails while the generated files are out of date. Never edit `VendorCatalog.generated.swift` or `VendorMarks.xcassets` by hand.

All text is in `Shared/Localizable.xcstrings`. Give titles the type `LocalizedStringKey` rather than `String` so that the compiler can extract them and Xcode can flag a missing translation.

The app reads:

- `GET /api/stats`
- `GET /api/stats/stream`
- `GET /api/history`
- `GET /api/fixed-ranges` for revisioned per-device totals, sessions and projects, including daily pages for omitted Today and This month sessions, with retained History from `GET /api/devices` when a range is unavailable
- `GET /api/all-time-projects` for paged project breakdowns when a device omits them from stats
- `GET /api/sync/settings/limitAccountPresentation` for shared account names and order
- `GET /api/subscriptions` (read-only shared billing records)
- `POST /api/live-activities/register` and `DELETE /api/live-activities/{activityID}` for ActivityKit push-token registration

Settings → Hub saves multiple Hub URLs. Tap a saved Hub to switch the app, widgets and Live Activity to that destination. Each URL has its own Keychain entry for the bearer secret. Existing single-Hub connections carry over on the first save.

When the Hub has APNs ActivityKit credentials configured, the app registers its Live Activity push token with the Hub. The Hub then sends remote updates while the app is suspended; without those credentials, local updates and the iOS background-refresh fallback still work.

The display language can follow the system or be set to English, Traditional Chinese, Simplified Chinese, Japanese, or Korean. The display currency and subscription conversion use the desktop currency catalogue and its built-in rates; USD uses the compact `$` symbol.

Insights leads to Projects, Tools, Models, Devices and Subscriptions. Open a project for its tool and model breakdown, or open Models to search by name. Partial project or model attribution stays visible when a device cannot supply the complete rollup.

## Quota presentation

Limits gives each provider group one card with dividers between accounts. Overview shows the first few providers the same way. Window names (Session, Weekly, Monthly) and their readings (`36% left`, `Reset 2d 2h`, `Updated 5m ago`) stay in English in every language, as on desktop; explanations are localized. Window relationships follow desktop too: primary Session and Weekly lanes sit side by side, lone lanes and Monthly or additional pools use a full row, Cursor windows each use a full row, and Antigravity groups pair their own rolling and weekly windows. Accessibility text sizes stack paired lanes. Supplied windows with unknown usage remain visible.

Authenticated `resetCredits` data adds the available reset count and sorted expiry countdowns beneath each account. An anchored popover shows exact dates and Claude grant coverage/restrictions without opening a full-page sheet. Missing or zero available counts do not create a reset row. Quota countdowns retain days/hours or hours/minutes and refresh every minute.

WorkBuddy groups can optionally show a combined quota in Customize AI Limits. The option defaults off and applies to app cards only. A total requires every account in the group to have a fresh, healthy, finite CREDITS allowance with matching pool, region and reset metadata; missing, failed or unlimited readings suppress it. Individual accounts stay visible. Encrypted local-app sessions retain their specific status instead of asking the user to sign in again. Notion AI, Goose and CatPaw use the desktop artwork and labels.

## System surfaces and freshness

The Home Screen gallery offers Liquid Glass, Transparent and Solid widgets with the same content options; Solid also supports Lock Screen accessories. Full-color wallpaper transparency and host blur currently use an isolated private WidgetKit descriptor bridge because the public removable container background does not provide those effects in full-color mode. The bridge is guarded and falls back to WidgetKit's opaque host if its runtime contract is unavailable, but it is not a supported App Store API. Small widgets pair one dominant reading with a daily-usage bar series, a compact second quota window, or the activity grid; medium adds top-tool columns or two quota-account columns; a single quota account expands its windows. Large adds stat rows and tool/model or a height-fitting provider/account list. Explicit quota-provider selection retains every matching account rather than only the first. Plan labels align trailing and per-account freshness sits beneath the identity, matching Desktop. Multi-account email labels are masked before entering the App Group cache. Settings → Widgets previews the real widget view at each size from the latest Hub snapshot. Medium widgets offer paired or stacked quota windows and chart-first or stats-and-chart activity layouts. The activity calendar uses compact squares with Desktop's maximum-relative intensity bands and month labels below the grid; the large family shows two chronological half-year strips. Shared defaults also control reset time and text contrast. Widgets using App Default follow those preferences, while explicit per-widget overrides retain precedence. Edit Widget includes an explicit All providers choice that overrides a named app default. Choose the background kind and size on the Home Screen. Live Activity source, account, window and display choices are available inline below the appearance gallery. Lock Screen accessories show compact usage or quota readings. Live Activities provide separate Lock Screen and Dynamic Island layouts, and mark expired content as stale. In Settings → Live Activity, each side of the compact island, the presentation shown beside other activities, and the expanded and Lock Screen layouts each pair an appearance with a data source — like the desktop menu bar: an automatic AI tool (lowest remaining or most recently used) or a named one, an account, a quota window, remaining or used, a period, and all tools or only the recent one.

Widgets read the latest App Group snapshot. The app publishes while connected, and iOS may run a background refresh; WidgetKit and Background Tasks choose their own update budgets. A widget timeline is not a continuous Hub connection. Remote Live Activity updates require a Hub/Worker built from this iOS branch, APNs configuration and a successful push-token registration. Older Hub builds without `/api/live-activities/register` retain foreground updates but cannot enable remote pushes. Use a Hub/Worker built from the integrated source for remote updates. A simulator build or local Activity update does not verify remote delivery.

The tab bar provides Overview, Limits, Sessions, Insights and Settings. Overview, Sessions and the breakdown pages share one period control with day, week, month and total. The date line beneath it switches a scope between its two variants: Today or Yesterday, This week or Last 7 days, This month or Last 30 days. Overview's summary lists messages, active time and cache hit rate; the first two add up the period's days in History, and any the Hub cannot supply are left out. The period's average speed is on Models, above the live speeds. Overview shows one compact row per quota window, with full account details on Limits. Overview follows desktop Home: the total, AI Limits, sessions, tools, models, devices and a trend, which can be reordered or hidden from the end of the page or from Settings. Insights follows the desktop dashboard and opens with Live Flow, which links today's devices, projects and sessions and lights the ones that are working, as on the desktop dashboard. It groups by tool when no session names a project, stands still under Reduce Motion, and is left out at accessibility text sizes, where Sessions carries the same information. Sessions deep links open the Sessions tab. A dismissible Overview invitation appears when neither widgets nor Live Activity are in use, and unavailable widget counts stay distinct from zero.

Sessions covers every period except total. Filter by tool, sort by recent activity or token usage, and search by tool, model or project. Open a session for its context, cache, models and subagents. The total above the list uses the selected period’s accounting totals, including usage without visible session details. It does not fetch conversation transcripts. Canonical titles appear only if the sending device and Hub have enabled title sync. Omitted session detail is disclosed while aggregate totals remain complete.

Codex and Claude rows show the recorded reasoning effort beside the model, including grouped conversations, without tying that setting to context/cache expiry. Senpi uses the Desktop artwork, and Muse Code follows the shared provider order. New provider accounts and quota windows remain driven by Hub data; configure their credentials in Desktop or the collector.

The app requests SSE stream v3 and applies session observation clocks to existing aggregate and device sessions without replacing their state, usage or transcript timestamps. Older Hubs retain their full-snapshot fallback. Ollama wallet balances stay monetary without an inferred quota meter, while included credits retain their reported percentage.

Untitled session rows put the tool and model on the same first line, matching the desktop fallback. The optional live speed beside the Overview total uses differences in each device's timed output and timed duration between Hub frames. It is separate from the period's average speed: it stays hidden without consecutive timed samples, and an idle reading dims before clearing.

## Distribution preparation

See [RELEASING.md](RELEASING.md) for the production Widget API decision, privacy declarations, candidate/signing setup, local archive/export checks, physical-device acceptance and the separate upload/publication steps. The current private full-color Widget host bridge is still a distribution blocker; the preparation does not change its appearance or upload a build.

## Local validation and CI

From the repository root, list destinations and copy the identifier of an installed iOS 26+ iPhone Simulator:

```sh
xcodebuild -project apps/ios/TokenMonitor.xcodeproj -scheme TokenMonitor -showdestinations
# Replace SIMULATOR_UDID with an available destination from the command above.
xcodebuild -project apps/ios/TokenMonitor.xcodeproj -scheme TokenMonitor \
  -destination 'platform=iOS Simulator,id=SIMULATOR_UDID' \
  -derivedDataPath /tmp/token-monitor-ios-build CODE_SIGNING_ALLOWED=NO test

# Hub / shared / Worker regression tests require the root Node dependencies.
npm ci
npm run verify
```

[The iOS workflow](../../.github/workflows/ios.yml) runs native tests and an unsigned Release device archive for iOS, icon or Hub/shared source changes on pull requests and pushes to `main`. It selects an available iPhone Simulator rather than requiring a particular model, checks that both privacy manifests are bundled, and retains logs and the `.xcresult` for seven days. It needs no repository secrets or Apple account. It can also be started with **Actions → iOS → Run workflow** after the workflow reaches the default branch. The existing Node CI continues to validate Hub and Worker behavior.

This workflow is a source-integration check. It does not sign, export, upload, run the distribution verifier, or establish App Store eligibility. The current private Widget host bridge is deliberately retained; the separate [distribution check](RELEASING.md#local-archive-checks) continues to reject it. No iOS upload is attached to the desktop `v*` tag workflow.

Debug builds accept launch arguments for reproducible UI checks without a Hub, starting with `--sample-data`. [`LaunchOptions.swift`](TokenMonitor/App/LaunchOptions.swift) lists them all. They are compiled out of Release builds.

### Shared model presentation

The app reads authenticated `/api/sync/settings/modelAliases` and refreshes its cached map when `syncSettingsRevisions.modelAliases` changes. It follows desktop manual aliases and `off` / `duplicates` / `prefix` grouping for model and session lists. Grouping folds the Hub's model tokens and model costs together without changing source records or repricing them. Custom pricing stays with the collecting device and Tokscale; iOS displays the resulting Hub USD costs. Session cache estimates use the optional `promptCache` observation, expire locally, and never infer an estimate from cache-hit percentages. Source-tagged background reviews and Cursor Grok Bot activity form separate groups ordered with interactive sessions by latest activity. Grok Bot identity survives model display aliases and mixed-model periods.


### Presentation contract checks

History calendar keys are projected into the local calendar for month labels and trend buckets; they retain their UTC representation for existing wire/heatmap projections. Optional `unpricedTokens` survives history decoding, weekly/range cost totals and model-alias folding; a zero known subtotal with missing prices is not shown as free usage. Cached Widget usage retains the Hub frame’s reporting-day key (separate from the last device freshness timestamp) across midnight; an unknown reporting day leaves history untouched, while credits text keeps the currency balance even when its meter has a percentage.

Live Activity preview samples are isolated from operational snapshots. Starting or updating an activity requires a configured destination and genuine store data; the explicit Debug `--sample-live-activity` fixture remains separate. Sources resolve freshness from their selected quota flag and timestamp, and automatic selection prefers healthy available readings. Explicit account references take priority over provider fillers; local and remote content states enforce the same 3,500-byte budget described in the [API contract](../../docs/API.md#post-apilive-activitiesregister). The Hub reuses `sessionLive.liveActivityExpiryAt` to schedule provider-lease transitions rather than defining another lease duration.

### Desktop feature alignment

Settings → Customize → Overview controls how many Tools, Models, Sessions and Devices appear (1–50 each, 3/3/3/4 by default). Running and waiting sessions remain visible beyond the configured preview count. These are local display preferences.

AI Limits shows source-currency Today/Month spending beneath account windows when the Hub supplies balance spend metadata. The details popover includes the other reported periods; unknown periods stay absent and zero stays visible.

Tap the live-speed reading on Overview, or open Models, to inspect model timing grouped by device. Each device retains concurrent model samples for eight seconds, uses their matched duration for its headline, and falls back to the device delta when attribution is missing or inconsistent. Device rates add across the fleet; model aliases combine matching counters for display. Missing timing has an explicit empty state.

Insights → Subscriptions reads the selected Hub's shared subscription document, versions 1 and 2. Records retain their original currency and billing cadence, account email masking, plan history, anchored and moved renewal dates, cancellation boundaries and top-up history. The monthly equivalent uses the Desktop display rates and billing rules, including this calendar month's top-ups. Edit records in Desktop. The app refreshes after authenticated subscription-version changes, keeps failures distinct from an empty list, and clears records on Hub changes. No subscription write endpoint is exposed by iOS.

### Automatic Live Activity

Settings → Live Activity offers Automatic and Custom. Automatic follows the macOS Notch priority: running or waiting sessions first, a fresh critical quota next, then today's usage while idle. While sessions are active, overlapping tool icons appear before the camera gap and the activity reading appears after it: the desktop's five-bar waveform for one running session, a count for multiple sessions, and a warm-colored conversation badge for sessions waiting for input. The expanded and Lock Screen headers reuse that activity reading, including the overlapping tool marks, mixed-tool count gradient and warm waiting badge. The five-bar motion uses a bundled frame font driven by system-updating stopwatch text at hundredth-second precision. Both app previews and Live Activities use this same path while the app is suspended, without repeated Hub or APNs updates. The frames sample the desktop bar heights and phase offsets; the cycle is one second rather than the desktop’s 1.05 seconds. Using time text as artwork is an implementation workaround, and system throttling can reduce its cadence. Reduce Motion, reduced-luminance Always-On display and stale content keep the bars still. Provider icons stay neutral; quota rings use the provider color. Lock Screen and expanded layouts follow the same selection. Custom retains the existing per-surface layout and source controls. Automatic is the default. Switching modes preserves the saved custom choices. The unreleased iOS app uses its current local settings format without migrating earlier development layouts. Waiting indicators require a Hub built with the optional waiting-session count; older Hubs retain running-session updates. Activity counts reuse the Desktop conversation groups rather than counting every accounting record: verified continuations and linked subagents share a reading, and running takes precedence over waiting within a group. Background review records are excluded. The app and remote push builders apply the same rules to Hub sessions. Desktop-only native sessions and activity observations not yet published to the Hub can still make local Desktop and remote readings differ.


### Upstream companion coverage

Mistral Vibe, Prime Agent and Jcode retain their desktop names and vector marks in usage and system surfaces. The limits catalog includes Mistral and OpenDesign. Mistral API and Vibe grants stay on separate rows; its wallet balance has no inferred quota denominator. MiniMax `CREDITS` readings display as points without a currency prefix or exchange-rate conversion.

Desktop quota-history previews and plugin quota modules are local desktop features, not Hub data endpoints. They are not exposed by this companion. Full and delta device uploads both trigger the Hub’s Live Activity publication path; the iOS client continues consuming authenticated stats and SSE.


The companion recognizes Gemini CLI independently from the Gemini model vendor, with separate artwork, plus Hark quotas and Thinking Machines Inkling model marks. Session summaries prefer the latest recorded main-session model and retain all model token shares; aliases apply to both the scalar latest model and usage buckets. Lifetime active-day counts require the Hub’s `activeDaysComplete` flag; incomplete or unavailable lifetime counts display as unknown. Qoder personal and team pools remain separate quota rows.
