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

The app does not collect usage by itself: run Token Monitor Desktop or the headless agent on the machines running your tools. Automatic Live Activity starts and remote updates additionally require Hub APNs configuration; ordinary foreground usage/limits and cached widgets do not.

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
- `GET /api/sync/settings/modelAliases` for shared model names and grouping
- `GET /api/subscriptions` (read-only shared billing records)
- `POST /api/live-activities/register-start`, `POST /api/live-activities/register` and `DELETE /api/live-activities/{activityID}` for ActivityKit start and update tokens

Settings → Hub saves multiple Hub URLs. Tap a saved Hub to switch the app, widgets and Live Activity to that destination. Each URL has its own Keychain entry for the bearer secret.

The display language can follow the system or be set to English, Traditional Chinese, Simplified Chinese, Japanese, or Korean. The display currency and subscription conversion use the desktop currency catalogue and its built-in rates; USD uses the compact `$` symbol.

## Behavior

[DESIGN.md](DESIGN.md) covers how readings look. This section covers what they mean and where they come from.

### Overview and periods

Overview follows desktop Home: the total, AI Limits, sessions, tools, models, devices and a trend. Reorder or hide sections, and choose how many rows each list shows, from the end of the page or from Settings. Running and waiting sessions stay visible beyond the chosen count.

Overview, Sessions and the breakdown pages share one period: day, week, month or total. Tap the date beside a period to switch between its two variants, such as This week and Last 7 days. Sessions covers every period except total.

- Messages and active time add up the period's days in History. A reading the Hub cannot supply is left out.
- The live speed beside the total compares each device's timed output between Hub frames. It is not the period's average speed, which is on Models, and it stays hidden without consecutive timed samples. Tap it for speeds by device and model.
- Costs the Hub cannot price are marked as incomplete rather than shown as free.

### AI Limits

- Window names and pairs follow desktop. Windows with unknown usage stay visible.
- Balances and spending stay in the provider's currency. A balance without a reported limit has no meter.
- Available resets appear beneath the account with their expiry. Tap them for exact dates and restrictions.
- WorkBuddy accounts can show a combined quota, off by default in Customize AI Limits. It needs a fresh, matching allowance from every account.

### Sessions

Sessions groups continuations and subagents into conversations as desktop does. Filter by tool, sort by recent activity or tokens, and search by tool, model or project. The total above the list includes usage without session details. Conversation titles appear only when the sending device and Hub have title sync enabled, and transcripts are never fetched.

### Insights

Insights opens with Live Flow, which links today's devices, projects and sessions. It groups by tool when no session names a project, and is left out at accessibility text sizes. Below it are history, activity and the breakdowns by project, tool, model and device.

Model names follow the Hub's shared aliases and grouping without changing the recorded usage. Subscriptions shows the Hub's shared records with desktop's billing rules; edit them on desktop.

### Widgets

The gallery offers Liquid Glass, Transparent and Solid widgets with the same options. Solid also supports the Lock Screen. Settings → Widgets previews each size and sets the shared defaults, and options chosen on a widget take priority.

Widgets read a snapshot that the app saves while it is connected or during a background refresh. iOS decides when they update. Account emails are masked before they are saved.

Transparent and Liquid Glass use a private WidgetKit bridge, because the public API does not offer those backgrounds in the full-color appearance. The bridge falls back to an opaque background when it is unavailable, and it [blocks App Store distribution](RELEASING.md#current-release-decision).

### Live Activity

Enable Settings → Live Activity and allow Live Activities in iOS Settings. When the app is open, it starts an activity locally for a running or waiting session. With [APNs configured](../../docs/configuration.md#ios-live-activity-remote-updates), the Hub can also [start it remotely](../../docs/API.md#post-apilive-activitiesregister-start) while the app is closed. The start alert contains no session or project name. The Dynamic Island and Lock Screen follow the macOS session-only mode. Waiting conversations appear first. Tap the activity to open today's sessions. A fresh, complete reading with no active conversations ends the activity. Stale or incomplete data cannot start or end it. The next session can then start a new activity. Dismissing it early suppresses automatic restarts until all sessions stop.

The activity shows tool names and statuses by default. Turn on Show session titles and projects to include available names on the Lock Screen and expanded Dynamic Island. Remote updates then send those names through APNs. The widget cache never stores the conversation rows.

While a session runs, the five-bar waveform moves without extra updates: a bundled font draws its frames from a system stopwatch. This is a workaround, and iOS may slow it down.

Opening the app recovers a missed start automatically. Use Update now in Live Activity settings to resume a dismissed activity. The Hub [updates active cards](../../docs/API.md#post-apilive-activitiesregister) on session changes and sends a low-priority heartbeat every four minutes while observations remain fresh and complete. APNs delivery is best-effort. Verify it on a signed device.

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

[The iOS workflow](../../.github/workflows/ios.yml) runs native tests and an unsigned Release device archive when iOS, icon, Hub or shared sources change. It uses any available iPhone Simulator, checks that both privacy manifests are bundled, and keeps the logs and `.xcresult` for seven days. It needs no repository secrets or Apple account. The Node CI covers the Hub and Worker.

The workflow does not sign, export, upload or run the [distribution check](RELEASING.md#local-archive-checks).

Debug builds accept launch arguments for reproducible UI checks without a Hub, starting with `--sample-data`. [`LaunchOptions.swift`](TokenMonitor/App/LaunchOptions.swift) lists them all. They are compiled out of Release builds.
