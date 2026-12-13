# Auto install updates

Token Monitor downloads an update on its own once automatic checking is on, but it never installs it for you: `autoUpdater.autoDownload` and `autoInstallOnAppQuit` are both `false`, so quitting does not install either, and the downloaded package waits in `%LOCALAPPDATA%\token-monitor-updater\pending\` for a click on the title-bar update pill that a tray user never makes.

This plugin performs that click on a policy timer. It goes through the app's own install path (`window.tokenMonitor.installAppUpdate()` → `quitAndInstall(true, true)`: silent install, automatic relaunch), so nothing in the app is patched or replaced.

## What it does

| Host state | Behaviour |
| --- | --- |
| No update, or not downloaded yet | Waits and shows the host's own status |
| Downloaded and the condition is met | Starts the countdown (60 s by default, 0 allowed), sends a notification, then installs |
| Input arrives during the countdown | Cancels this attempt and restarts the idle clock |
| `installRetryBlocked` (attempt spent) | Stops trying and asks for an app restart |
| Install requested but the process never exits in 90 s | Counts it as a failure and cools down for 60 min |

The check runs every 15 s and also reacts to the host's `appUpdate:push`, so a finished download is handled immediately.

## Conditions

| Trigger | Meaning |
| --- | --- |
| When idle (default) | Install after the app has received no input for the idle minutes (10 by default). A window parked in the tray counts as idle. |
| Inside a daily time window | Install only between the start and end hour (03:00–06:00 by default); equal hours mean all day. |
| As soon as it downloads | Install at the end of the countdown whenever a download finishes. |

Two more switches: notify before restarting (on), and wait while a session is running (off — restarting the tracker does not stop the AI tool that produces the session).

The card offers **Install now** (5 s countdown, cancellable) and **Snooze 1 h**.

## Installation

Import this folder, or the built `.tmplugin`, through **Settings → Plugins → Install from file**, review it, then enable it and keep at least one placement (Home or the plugin page).

## Limits

- The plugin activates when one of its views mounts. Removing the view from every placement stops it; the host does not run a background thread for a plugin without UI.
- Only the main window can install: the install bridge exists in the main window's preload, not in the notch, tray or dock renderers. The card says so there instead of pretending.
- It never downloads. Downloading stays with the host's automatic-check setting; this plugin only acts after a package is downloaded.
- It does not bypass the host's guards: `installBusy`, `installRetryBlocked` and a spent attempt are respected.

## Data

Two `localStorage` keys only: `tmai.snoozeUntil` and `tmai.lastInstallAt`. No files, no network, no backend process.

## License

MIT, see [LICENSE](LICENSE). Author: RainShade.
