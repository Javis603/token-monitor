# Token Monitor for iOS

The iOS app is a read-only SwiftUI client for an existing Token Monitor Hub. It does not run collectors or store provider credentials.

## Status and source builds

The source is available here under the repository's [MIT license](../../LICENSE). This experimental companion app is available as a source build. Desktop installers do not include the iOS app. See [RELEASING.md](RELEASING.md) for distribution preparation and the remaining device, signing and Widget API checks.

## Requirements

- Xcode 26 or later
- iOS 26 or later
- Swift 6.2 (included with Xcode 26)

## Run locally

1. Clone the repository and open `apps/ios/TokenMonitor.xcodeproj` in Xcode. Use the shared **TokenMonitor** scheme. The iOS project has no third-party package dependencies and does not need `npm install` to build.
2. Choose an iPhone Simulator running iOS 26 or later and run the app. For a preview without a Hub, open a SwiftUI preview in Xcode.
3. For a physical device, select your own signing team for both the app and Widget extension. If the checked-in bundle IDs/App Group are unavailable to that team, use matching identifiers and update both entitlements plus `SharedSnapshotStore.appGroupIdentifier` (in `Shared/SharedSnapshotStore.swift`). Enable the matching App Group on both targets. Keep signing material outside Git.
4. In Settings → Hub, enter your Hub URL and shared secret. Start a Hub using the root [setup guide](../../README.md#multi-device-sync); a device must be able to reach it over HTTPS or the local network. `localhost` on an iPhone refers to that iPhone, not the Mac. iCloud Drive sync is not an iOS Hub endpoint.

Run Token Monitor Desktop or the headless agent on the machines running your tools. The app reads an existing Hub over HTTP and Server-Sent Events. It requires no changes to the desktop app, agent, Hub or Worker.

## Architecture

The Xcode project uses synchronized folders: a file added to a folder below joins that folder's target without a project edit.

| Folder | Contents |
| --- | --- |
| `TokenMonitor/App` | Entry point, tabs and `AppRoute` navigation |
| `TokenMonitor/Core` | `Models` (defensive decoders for the Hub wire contract), `Networking` (REST and Server-Sent Events), `Security` (Keychain), `State`, `Formatting`, and `Presentation` (view-independent rules such as session grouping and chart bars) |
| `TokenMonitor/DesignSystem` | Shared components described in [DESIGN.md](DESIGN.md) |
| `TokenMonitor/Features` | One folder per tab |
| `Shared` | Code, strings and artwork compiled into both the app and the widget extension |
| `Shared/Vendors`, `Shared/VendorMarks.xcassets` | Tool and provider names, order, colors, model rules and marks |
| `Widgets` | Home Screen and Lock Screen widgets, Live Activity and Dynamic Island |

`SessionTimeline` prepares session lists, details, Overview previews and Live Flow from an immutable Hub reading off the main actor. Its selection key must include every input that changes the result, such as the search text or locale. The 30-second clock rechecks activity even when the Hub is quiet. `SystemSurfaceCoordinator` also builds snapshots off the main actor and checks the publication number before saving, so a superseded frame or a previous Hub cannot overwrite the current snapshot.

The project includes the vendor catalog and artwork. To refresh them from the desktop sources, run `node apps/ios/scripts/sync-vendors.js` from the repository root. Add `--check` to compare without writing. Xcode builds use the checked-in resources directly.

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

Settings → Hub saves multiple Hub URLs. Tap a saved Hub to switch the app, widgets and Live Activity to that destination. Each URL has its own Keychain entry for the bearer secret.

The display language can follow the system or be set to English, Traditional Chinese, Simplified Chinese, Japanese, or Korean. The display currency and subscription conversion use the desktop currency catalogue and its built-in rates; USD uses the compact `$` symbol.

## Behavior

[DESIGN.md](DESIGN.md) covers how readings look. This section covers what they mean and where they come from.

### Overview and periods

Overview follows desktop Home: the total, AI Limits, sessions, tools, models, devices and a trend. Reorder or hide sections, and choose how many rows each list shows, from the end of the page or from Settings. Running and waiting sessions stay visible beyond the chosen count.

Overview, Sessions and the breakdown pages share one period: day, week, month or total. Tap the date beside a period to switch between its two variants, such as This week and Last 7 days. Sessions covers every period except total.

- Messages and active time add up the period's days in History. A reading the Hub cannot supply is left out.
- The live speed beside the total compares each device's timed output between Hub frames. A measured zero displays as `0 tok/s`. After eight seconds without a new sample the last figure dims, and after three minutes it becomes a dash. Models shows the selected period's average separately. Tap it for speeds by device and model.
- Costs the Hub cannot price are marked as incomplete rather than shown as free.

### AI Limits

- Window names and pairs follow desktop. Windows with unknown usage stay visible.
- Balances and spending stay in the provider's currency. A balance without a reported limit has no meter.
- Available resets appear beneath the account with their expiry. Tap them for exact dates and restrictions.
- WorkBuddy accounts can show a combined quota, off by default in Customize AI Limits. It needs a fresh, matching allowance from every account.

### Sessions

Sessions groups continuations and subagents into conversations as desktop does. Tap a tool icon to filter, sort by recent activity or tokens, or search by title, tool, model, project or device. A match keeps the whole conversation visible. The total above the list covers the selected tool or all tools for the period, including usage without session details. Calls, cache hit rate and speed cover the group, while context and prompt cache describe the latest main run. Conversation titles appear only when the sending device and Hub have title sync enabled, and transcripts are never fetched. As on another desktop connected to the same Hub, a session visible only on the source machine appears here once it is synced.

### Insights

Insights opens with today's tokens, cost, component split and activity. When live speed is enabled, the sparkline shows the latest 60 observations from the past five minutes. Its time axis ends at the latest measurement and stays in place during pauses. Tap the rate for the model breakdown. Live Flow links today's devices, projects and sessions. It groups by tool when no session names a project and switches to rows for VoiceOver and larger type.

Attribution ranks up to four tools, models, projects or devices by tokens or cost. The period menu shares the Overview selection. Tap the heading for the complete list.

The activity heatmap and trend each have their own metric. Daily breakdown lists the days reported for the selected trend range, even when the chart groups them into weeks. Open Trend for monthly history. Lifetime totals and the activity heatmap follow the trend. The subscription summary shows the monthly equivalent and next renewal from the shared subscription records.

Model names follow the Hub's shared aliases and grouping without changing the recorded usage. Subscriptions shows the Hub's shared records with desktop's billing rules; edit them on desktop.

### Widgets

The gallery offers Liquid Glass, Transparent and Solid widgets with the same options. Solid also supports the Lock Screen. Settings → Widgets previews each size and sets the shared defaults, and options chosen on a widget take priority.

Widgets read a snapshot that the app saves while it is connected or during a background refresh. iOS decides when they update. Account emails are masked before they are saved.

Transparent and Liquid Glass use a private WidgetKit bridge, because the public API does not offer those backgrounds in the full-color appearance. The bridge falls back to an opaque background when it is unavailable, and it [blocks App Store distribution](RELEASING.md#current-release-decision).

### Live Activity

Enable Settings → Live Activity and allow Live Activities in iOS Settings. With the app open, a fresh, complete Hub reading starts a Live Activity when a session is running or waiting. The Dynamic Island and Lock Screen follow the macOS session-only mode, with waiting conversations first. Tap the activity to open today's sessions.

Tool names and statuses appear by default. Enable Show session titles and projects to include available names on the Lock Screen and expanded Dynamic Island. Live Activity session data stays out of the widget cache.

iOS schedules background refreshes and may delay them. A refresh can update an existing activity or end it when all sessions have stopped. Stale or incomplete data cannot start or end an activity. A new activity needs the app in the foreground. After dismissing a card, choose Update now to resume tracking or wait for the app to observe an idle interval and a new session.

While a session runs, the five-bar waveform moves without extra updates: a bundled font draws its frames from a system stopwatch. This is a workaround, and iOS may slow it down.

## Local validation

From the repository root, list destinations and copy the identifier of an installed iOS 26+ iPhone Simulator:

```sh
xcodebuild -project apps/ios/TokenMonitor.xcodeproj -scheme TokenMonitor -showdestinations
# Replace SIMULATOR_UDID with an available destination from the command above.
xcodebuild -project apps/ios/TokenMonitor.xcodeproj -scheme TokenMonitor \
  -destination 'platform=iOS Simulator,id=SIMULATOR_UDID' \
  -derivedDataPath /tmp/token-monitor-ios-build CODE_SIGNING_ALLOWED=NO test
```

See [Local archive checks](RELEASING.md#local-archive-checks) for device builds and distribution checks.
