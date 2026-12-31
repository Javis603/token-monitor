# Desktop

- [Windows materials](#windows-document-windows) · [Edge Dock displays](#edge-dock-displays) · [Windows Dock material](#windows-edge-dock-material) · [Notch](#notch-presentation)
- [Source switching](#widget-mode-switching) · [Publication](#publication) · [Live activity](#live-activity) · [Snapshot identity](#snapshot-identity)
- [Tooltips](#native-tooltips) · [Controls](#controls) · [Platform copy](#platform-specific-copy) · [Plugins](#desktop-plugins)

## Renderer lifetime

Desktop windows share a renderer through process-per-site. Keep collection and archive work in the usage worker. A renderer crash affects every surface. Reload affected pages with bounded retries and republish settings and stats on load.

On hibernation, one surviving Dock, Notch or history page asks Chromium to release unused resources. A Dock card first loaded afterward can request another release once Dock and Notch interaction ends and dependent windows close. Revisiting a loaded card does not repeat it.

In tray-only mode the main widget's page is released after ten minutes hidden, with no user setting. On Windows this applies only with Icon only selected and also waits until no other app window is open and no other WebContents shares the renderer process. macOS and Linux instead wait for dependent windows and for tray artwork that needs the live renderer. On every platform the idle release also waits while a reveal or plugin UI work is pending, or while the page has Settings, an editor or an unsaved draft open. A page that does not confirm within a second is kept and asked again later. The macOS screen-lock release is immediate and does not ask the page.

The tray, shortcut and second-instance paths recreate the page while the main process and usage worker stay alive.

Renderers use `--max-semi-space-size=8 --expose-gc`. Main keeps Electron's default heap sizing. Defer idle heap collection during quit or while a window has focus. Skip the renderer pass if any window shows content. Never queue collection on a loading or unrequested page, since it could pause the first reveal. `idleHeap.js` limits inspector waits to 10 seconds. Three consecutive failures disable only main collection. See [measurement guidance](../testing.md#desktop-idle-and-live-rate-measurements).

Linux Wayland sessions default to XWayland when `DISPLAY` is available so window positions can be restored; explicit `--ozone-platform` arguments take precedence. Native Wayland saves window dimensions while preserving existing saved x/y because global window positioning is unavailable.

Sidebar and quota-history windows fit their painted card bounds, including during spring motion, so system window screenshots and window pickers do not include a display-height transparent canvas. Their native material, outline and content use the same window-local coordinates; existing content crossfades and pointer routing follow the painted card. On macOS, input outside the painted card is forwarded to windows behind it; an active press or drag retains capture until release. Windows quota-history backdrops use the card-sized HWND without native region clipping. Linux and unsupported native shapes retain rectangular material fallbacks.

The widget shares one dialog and one Home card between the annual recap and the community leaderboard. Main gives the seasonal recap priority, including its deferred card. After a recap offer, the leaderboard waits for another launch or local day. Showing the leaderboard dialog records “Later” immediately. Opening the leaderboard in either window or dismissing its card retires the invitation locally. Browsing never opts anyone into sharing.

If saving either invitation fails, main remembers the choice for this session and retries on the next invitation check and once before normal exit. A choice that still cannot be saved at exit can reappear as a prompt after restart.

## Windows document windows

Use a transparent background for Windows document windows. `windowsBackdrop.js` clears Accent policy on exit and restores transparency after removing system material. `setBackgroundMaterial('none')` alone cannot undo an opaque background. Keep a hidden host transparent until paint, handle paused frames and reapply system material just before reveal to avoid an opaque flash.

The tray popover uses a standard Windows host with a transparent background and native DWM transitions disabled. Electron's transparent host can still scale the popover content with that flag. Switching modes transfers the retained page to the appropriate host, so the popover can appear at full size as soon as the page paints. Tray clicks and the global shortcut can toggle a pending reveal before the new host becomes visible.

Never save a widget or Dashboard size straight from `getBounds()`. At fractional display scales it reads back larger than the size that was set, so a window opened from it grows every time. `keepIntendedSize()` keeps the saved size unless the user resized the window.

The Windows widget transfers a retained `WebContentsView` between `BaseWindow` hosts when the floating bubble changes frame. Dashboard and other platforms retain `BrowserWindow`.

- Only the current host can close or resize the view. Resolve IPC senders through that host, count windows with `BaseWindow.getAllWindows()` and register listeners once per page.
- Serialize transfers. Drop superseded requests before moving the view. Keep drafts and subscriptions through visibility changes without refilling forms.
- Capture focus and scroll offsets including zeros before reparenting. Keep the expanded snapshot through collapse and restore before visible paint. A paused frame needs immediate restoration and callback cancellation before advancing. Never overwrite pending state. Release DOM references afterward.

## Edge Dock displays

On macOS and Windows, all-displays mode keeps placement, reveal, detail and full-screen state per display. Remember positions across reconnection and default to the selected edge. Share content and refresh requests. Returning to single-display mode restores its position and cross-display dragging.

`edgeDockFrame()` in `edgeDock/geometry.js` names the axes of each edge, so the four edges share one geometry; do not add per-side branches. Cells stay upright, 56 across and 70 down, on every edge. Each axis fits its own scale, below 100% if needed, so no cell is dropped. Attached placements save `side` and `offset` along it, null until the rail is first moved. Earlier versions, which had only side edges, saved the default of 0.3 instead, so loading reads that as null there and nowhere else; floating ones also save `floatingX`, use `offset` for the vertical position, and keep in `side` the axis they lie on.

`edgeDockEdges()` is what a rail attaches to: the display's own borders on macOS, where the menu bar and the Dock leave room beside them, and the work area on Windows, where a taskbar fills its edge. The rail, its handle and reveal strip, and the corner track use it. A floating rail at rest and the size a rail is fitted to use the work area on both, so a rail keeps its size as it detaches. Cards open next to the rail and never under the menu bar. macOS windows are at `status` level to show over the menu bar and the Dock, and only the painted shape takes the pointer there.

A rail held past a corner wraps round it. `edgeDock/cornerPassage.js` computes where it is and what it looks like, and a second window, the stage, shows it. The stage is made as a drag starts, because its page takes a moment to load, and is destroyed once the rail is let go and back at rest; at rest nothing runs. Its outline only ever moves one way between the two tips once both arms stand out: a short arm grows out of the other's side. Interpolating an arm's end from one edge to the other point by point folds it instead. A bent rail straightens before it leaves the border. Wrap state (`passage`, `reversed`) is never saved, and every drag placement is already a valid resting one. Two of the corners reverse the reading order; cells stay reversed while held and return to reading order after release. Reduced motion swaps edges without the passage.

A window's frame and its page's paint reach the screen separately, so neither the rail's window nor the stage is moved by its origin and resized while it can be seen. `edgeDock/stageHandoff.js` hands the rail over: the window taking over is placed and painted at zero opacity, its page confirms two animation frames at that size, and then the two swap in one step. Motion clocks start with the swap. A stage that does not load or answer in time leaves the rail to change edges unseen, without motion. On macOS the native outline is the only visible one under Liquid Glass and shows a frame or two before the page does, so on the stage it follows the page's frame reports (`edgeDock:stageFrame`) and, for a straight rail, spans every frame that may still be on screen (`bodyAround()`).

A floating rail keeps its axis for as long as it is held. Near an edge across it, `edgeDock/ghostPreview.js` shows the rail's resting silhouette there in a click-through window that exists only during a drag. A drop settles whether the rail always shows before it is saved, because saving syncs the dock at once and leaving always-visible hides it. Letting go runs `reflowBody()`: the rail never tilts, its box gathers against the edge and springs out along it, the shoulders are drawn only once it touches, and captions are hidden while there is no room for them. Every frame's page, mask, glass and region come from that one shape. Reduced motion shows the preview at once and docks without the reflow.

Beside a left or right rail the detail card moves on `CARD_SPRING` and its readings crossfade in place. Along a top or bottom rail it uses the shorter `CARD_GLIDE_SPRING`, and the old reading leaves and the new one arrives in the direction the pointer went.

Keep placement and material across reveals. Load the rail at startup, handle/refresh on first display and detail on entry or click. Send current state when ready and reuse loaded pages. Skip unrequested windows during idle cleanup. Electron can report loading finished even without a document.

## Windows Edge Dock material

Dock clicks must reach the renderer without activating the window, including after unlock. The Windows input hook relies on Electron observing `WM_MOUSEACTIVATE` before Chromium consumes its private `Chrome.IgnoreMouseActivate` touch-menu property. A successful `SetPropW` alone cannot verify that Chromium still honours it. Windows CI runs `node_modules/.bin/electron tests/electron/windowsNonActivatingInput.fixture.cjs` to check repeated native replies and force garbage collection during window movement and resizing. Keep message forwarding out of Koffi callbacks because re-entering V8 on Koffi's stack can terminate the app.

Windows 11 Edge Dock uses a single helper with HostBackdrop clipped to the renderer's curves; HWND-wide Acrylic/Accent cannot preserve the concave outline. Electron owns input. Native underlays stay disabled, nonactivating and directly below their content windows.

Changing the Windows dock material attaches or disposes only the native underlays. Content windows and any open detail card stay alive; a callback from a disposed underlay cannot update its replacement's material state.

Windows rail dragging and detail-card transitions follow renderer animation frames: a nominal 16 ms main-process timeout can round up to about 31 ms on Windows. Main still owns native cursor coordinates, placement, geometry and button-state checks; its timers and cursor polling remain fallbacks if frame delivery stops.

Windows Edge Dock keeps its detail-card window at the display's work-area height, because resizing a transparent window every frame stalls Chromium and exposes unpainted rows. While the card moves, the window has no native region and ignores input, so Chromium clips the outline and reading in one frame; the HostBackdrop glass follows one frame behind to match Chromium's presentation. At rest, or once the pointer enters the card, the exact region and input return. Transparent space outside the card can appear in a window capture. If the shape cannot be applied, the window falls back to the card's own bounds. A switch must not run long layout while the card springs: Windows never copies the outgoing card (beside a side rail the new reading replaces it directly, along a top or bottom rail only the new one moves), and on every platform collapsed session groups in the card build their rows only when opened.

Share renderer curves at physical display scale and position against `GetWindowRect`, not rounded Electron DIP bounds. Unchanged hover updates must not re-show underlays. Lower the tinted fallback only after native attachment succeeds; a failed generation retries only after all its surfaces are disposed. EOF, parent exit and content-window closure must remove native windows. All dock windows share the helper, and one can close while its updates are still in the pipe, so a missing content window ends only its own surface and never the helper.

Local Windows development requires `npm run build:windows-dock`. Packaging builds the helper with the OS .NET compiler/WinRT metadata and includes it outside ASAR, so Windows artifacts require a Windows build host. User-facing material settings are covered in [configuration](../configuration.md#widget-gui).

## Native tooltips

Electron surfaces and the system tray do not show OS-native tooltips on any platform. Use accessible labels for controls and descriptions for supplemental metadata rather than HTML `title` attributes; SVG chart descriptions use `<desc>`. Keep app-rendered detail tooltips for quota and chart information. Reduced-motion overflow text remains manually scrollable instead of falling back to a native tooltip. This also avoids native tooltip windows remaining over other apps when a floating surface hides or changes input handling.

## Controls

**Dashboard background.** The Dashboard follows the main window's glass mode by default. An explicit Dashboard background applies only to that window and still respects system accessibility settings. A saved legacy opaque Dashboard opens with the solid background selected.

**App pickers.** Host-rendered single-select fields use the shared renderer select control; the native element remains the value/change interface. `appSelects` owns discovery and disposal of dynamic fields, while field-specific metadata stays with the app. Only the visible trigger activates a picker; labels supply its accessible name without forwarding hover or clicks. Short lists remain compact, long lists offer search, and focused account/model pickers survive background refreshes. System menus retain their own controls. Plugin content uses shared pickers by default, with an author-controlled native opt-out; see [shared dropdowns](../plugins/author-ui-options.md#shared-dropdowns-in-the-desktop-app).

## Notch presentation

The experimental macOS Notch owns its fixed pages under `renderer/notch/` and shares data projection, formatting, account-title and plan semantics, and Home's compact window order (`homeOverview.compactWindowRank`) with the other surfaces. Stored `notchItems` now selects only limit providers, their order, hidden accounts and the Codex account policy; old usage items and pinned windows are ignored. `notchSummaryMode` defaults to `sessions` and deliberately does not convert the old follow-tray flag. The panel uses one shell renderer; details live in its fixed pages rather than a separate hover window. Attached glass uses the camera scrim as its only tint layer instead of adding the native tint again. Automatic quota alerts rank and display the tightest metered pool of the shared headline account; hidden or unselected accounts do not supply alerts.

The resting Notch window passes the pointer through with moves forwarded, and takes input only while the pointer is on the visible entry, as the Edge Dock handle does. Do not bring back a system-wide mouse monitor: the click-through window let each observed click reach the app beneath as well. Vertical page wheel events carry no gesture phase, so those swipes tell momentum from a new swipe by reversal and by a rise after decay; a plain time gap blocks back-to-back swipes. Horizontal swipes use an application-local AppKit monitor filtered to the open Notch window; other scrolling stays in Chromium. Native code owns tracking and callback lifetime, the controller gates delivery, and the renderer owns navigation and previews.

Attached Liquid Glass updates the native camera scrim and outline together; a failed native update must immediately restore the SVG fallback. Hover geometry and summary content share the same animation progress; content scaling must preserve camera clearance even during spring overshoot. Visual transforms must not change measured summary widths.

The seven-day chart takes its newest bar from live Today accounting and past days from History (`notch/history.js`). A missing day stays unknown, and reads as zero only when the transport is available and every joined device answered for its History. The answer is dropped when the backend generation, local date or History enablement changes; a new revision keeps the previous answer until the reload lands, and remote reloads are throttled to one a minute.

## Widget mode switching

`settings.hubMode` selects local IPC, a Hub client with SSE and local sync, an embedded Host, or local collection with iCloud file reconciliation. Preserve [exclusive collector ownership](../architecture.md#collector-pipeline) across switches.

### Source ownership

Each committed source change invalidates the previous generation immediately, including a port or secret edit within Host mode. `sourceLifecycle.mts` serializes replacement, drains the previous iCloud writer and closes superseded Hub workers before rebinding. A late start must neither announce a listener nor trigger local fallback. Reads wait for selection to settle, and a live Host push supersedes its initial snapshot. iCloud startup and teardown wait up to 15 seconds for discovery. A late read can still update the same active generation. Accepted writes and deletions must finish before switching sources, even after that deadline. Subscription network requests run independently. Quitting fences callbacks synchronously without waiting for remote connections to close.

### Saved Hubs and device controls

`hubProfiles.js` keeps each Hub's name, URL, secret and Device ID in the credential store. List only profile IDs, names and redacted endpoints in the renderer. Switching the active Hub uses the normal settings transition and resets [optional sync consent](hub-sync.md#desktop-consent-and-recovery). Clear `lastPostedDeviceId` on a mode or Hub URL change to avoid deleting a device on the new destination. Keep pending title revocations bound to their original destination. Removing the active profile selects the first remaining Hub or disconnects if none remain.

Key device controls by connection and Device ID. Reset them on a backend change even if IDs recur. Unrelated pushes preserve edits and pending confirmations. Client connection drafts survive panel changes and settings/status pushes until cancellation or a successful save with no newer edits.

### iCloud identity and deletion

Main persists former Device IDs across mode/ID changes; `icloudSyncRuntime.js` cleans them only after publishing the replacement. Failed publication leaves the former record visible; failed cleanup retries after restart. Until confirmed, aggregate one visible former identity rather than double-counting old and new records. `icloudSync.js` retains revisions and this writer's complete deletion targets locally; losing those targets on restart could resurrect deleted devices. Older ledgers cannot overwrite an unreadable deletion snapshot with an empty one. Tombstones hide records, not erase cloud files.

Manual device removal requires a known remote device marked stale in main's latest fetched stats; internal identity cleanup is separate. iCloud rechecks the current file before tombstoning. Hub deletion remains unconditional, so the main-process eligibility check and deletion are not atomic.

## Publication

`statsPublisher.js` owns whole-snapshot publication. `deviceState.js` owns immutable accounting. Take ownership of deserialized worker summaries and copy in-process inputs. Frozen periods, ranges and detail may be shared across quota updates and read-only sinks. Queued uploads retain their original daily sessions. Previews, explicit snapshots and ordinary or observed sinks require detached copies. Invalidate projections on relevant setting or clock changes.

- Client mode batches local/Hub updates into one publication per second, favors Hub reasons, and flushes before connection-status delivery so a delayed event cannot undo a disconnect. Settings receives the local quota snapshot with probe state, including before the first usage snapshot and while sync publication is pending.
- Hub stream liveness follows received bytes, including heartbeat comments and partial snapshots. After 90 seconds without bytes, the widget disconnects and retries for a complete snapshot; opening a connection has a separate 15-second deadline. Local publications must not postpone the renderer's periodic REST reconciliation; while the stream is connected, that reconciliation downloads only when stream data is older than its interval.
- A local record overlay is not proof of upload. Preserve the Hub's receipt time as presentation-only `hubReceivedAt` (null before receipt), outside DeviceRecord; device freshness uses the backend's stale flag.

### Widget and Dashboard delivery

`statsDelivery.mts` uses one snapshot ID. Dashboard receives a full projection with device project rollups. The widget omits those rollups and can receive Today/Month session deltas after a successful widget send or read. A queued cold preview cannot establish the base. Reload, source change or mismatch requires a full current snapshot before further deltas. Recover from main without a Hub request.

Hidden widgets skip full pushes unless tray artwork or the floating bubble needs the renderer. Keep status and activity updates flowing and send a full snapshot on reveal. macOS can start asleep with a plain icon or matching same-version template. Cache only built-in app/provider marks, never badges, readings, plugin artwork or generated frames. Wake for missing marks or renderer-dependent layouts.

### Live rate

Main derives matched rates and up to five minutes of history from accepted Today snapshots. Dashboard follows its device picker. The footer and Dock follow the live-rate scope, even while hidden. Footer updates travel independently of stats.

## Live activity

- Live activity is a separate, serial, generation-fenced lane with bounded source watching and periodic reconciliation, including interval mode. Events arriving during reads/ticks are retried. `sessionLive` owns leases and transcript fallback; provider registration and identity checks belong in the [activity adapter contract](../providers/README.md#adding-a-live-activity-adapter). Process identity must verify liveness, not merely a reused PID; failure stays unverified.
- Immutable `period.sessionActivity` overlays share accounting maps and bypass scans, archives, aggregation, full-summary IPC and uploads. Ordinary publication materializes `liveActivity`. Activity has its own clock and must not advance the accounting date/timestamp. Zero-token `nativeSessions` stay local; unarchived usage identities take precedence per period. Discovery/caches are bounded, with no recursive history watcher.
- Reads, pushes and activity patches use one stamped snapshot. Concurrent pushes supersede reads only within the same Hub source/generation; reads preserve transport status. Future peer timestamps cannot beat current local activity, and later remote aggregates must not erase fresh local observations. Live status may replace archived status without replacing archived counters.

## Snapshot identity

Replace immutable objects because caches depend on identity. Keep device sessions and aggregate all-time sessions out of routine IPC. `stats:allTimeSessions` resolves a snapshot ID from its captured device, clock, policy and activity. Retain original Hub and cold preview inputs. Never join newer accounting to older totals or accept a result across source generations.

Load detail only for active readers. A visible view may retain a same-source map during refresh. An inactive map expires with the snapshot, even across deltas. Release lookup history on widget hibernation or last Dashboard close without a widget. When older snapshots are dropped, reset the adaptive threshold so the next idle pass can reclaim them. Keep current accounting for tray, Dock and reveal. Use `stats:archivedSessionCount` for the local count and bounded projections for identity-only readers such as Grok Bot membership; they must not force all-time completion or expand the wire record. Apply title hiding after activity joins.

Session device labels are a desktop presentation projection resolved from the captured device session maps before IPC strips them. All-time labels use the same captured inputs as their lazy session list; they do not add provenance to the accounting wire record or force full-history completion on every publish.

## Platform-specific copy

Copy that names OS-specific UI (menu bar vs system tray, Dock vs taskbar, Cmd vs Ctrl) must not list every platform in one string. `src/electron/renderer/i18n.js` resolves `key@<process.platform>` before `key`, then the same two keys in English, so a variant is added only where a platform differs.

- **Base entry.** The base `key` is the general (non-macOS) wording and the fallback for platforms without a variant or before `appInfo` loads. Add a `key@darwin`, `key@win32` or `key@linux` entry only for platforms that read differently.
- **Every locale.** Variants exist in every locale with the base's placeholders; `tests/electron/i18n.test.js` enforces both.
- **Resolution.** `t()` and `applyTranslations()` in `src/electron/renderer/app.js` pass `state.appInfo.platform`; other windows that call `i18n.translate()` without a platform get the base entry. Do not branch on the platform in the renderer to choose between two keys of the same message.
- **Shared placeholders.** `PLATFORM_PARAMS` in `src/electron/renderer/i18n.js` supplies values that depend only on the platform, such as `{devtoolsKeys}` for the many browser-DevTools setup steps. Callers may still pass their own value.
- **Shortcuts.** Accelerators are stored portably (`CommandOrControl`, `Alt`); `formatWindowToggleShortcut(shortcut, offLabel, platform)` in `src/electron/windowShortcut.js` renders them as Cmd/Option on macOS and Ctrl/Alt elsewhere.

## Desktop plugins

`electron/plugins/runtime.js` routes host data and demand. `manager.js` owns revision trust and one backend per plugin. [Author UI](../plugins/author-ui-options.md) shares the isolated renderer without Node integration. It cannot be terminated independently. A Node backend has OS-user authority. Host data filters cannot sandbox trusted local code. Native controllers own window geometry and input.

- [Quota modules](../plugins/author-limits.md) use a desktop-only registry and one demand-driven sampler. Exclude readings from device records, Hub, history, alerts and macOS Widget snapshots. Host-managed credentials live in `plugin-credentials`. Only backends can read secrets and make proxy-aware requests.
- [Business data](../plugins/author-data-resources.md) reuses selected-source snapshots, history and native rate tracking. Never probe or duplicate collection. Respect host privacy and active ownership. Query filters confer no per-plugin access grants. Preserve immutable cursors on ordinary updates and revoke them on privacy or source changes.
- Visible owners share a backend. Losing one mount must preserve the others. Stop after the last demand unless a call or enabled background task remains. With no active plugins, start no process, sampler or recurring projection.
- [Management](../plugins/distribution-design.md) must confirm conflicts and unsaved work and revalidate previews before cleanup. Cancellation before cleanup preserves drafts and backends. Recheck selections after awaits. Release only affected mounts, including on rollback. Preserve renderer-independent recovery. Only `electron/plugins/officialSources.js` establishes official provenance.

## System monitoring

The desktop System monitor is a local, default-off experiment in Settings → General. When it is off, omit the Dashboard tab, Home and Edge Dock choices and sharing controls without removing saved layout entries. Load the desktop service and monitoring assets only when enabled. Turning it off stops sampling, clears live history and revokes the saved sharing approval. The headless agent has its own opt-in.

When the desktop stops a sampler, process identity or sensor worker, it waits for that worker to exit before starting a replacement for the same role. If a native call prevents the worker from exiting, its readings stay unavailable until it exits. Restart the app if the worker never returns. An uncaught sampler error follows a separate path. It rejects pending reads immediately, and the next read can start a replacement before the failed worker emits `exit`.

On macOS the main process acquires the sampler’s Mach host port synchronously at worker startup and releases it on `exit`, including after forced termination. The worker borrows the port for its counter queries.

The desktop sampler’s idle timeout exceeds the longest [publication interval](../API.md#put-apisystem-and-get-apisystem) by five seconds. This preserves CPU and I/O baselines between scheduled publications even with all monitoring views closed. The first sample after startup or a worker restart needs a second reading to calculate rates.

Dashboard → System reads local counters on demand. The Home module and Edge Dock reuse the same desktop sampler. On macOS and Windows, process names, grouping, icon paths and hardware discovery use a separate worker on demand so a slow native lookup cannot interrupt counter sampling or publication. It stops when process ranking ends. Linux uses asynchronous filesystem reads for app and adapter discovery in the sampler worker. A visible reading surface requests approximately one update per second. The default Home layout hides System. When monitoring is enabled, saved layouts follow `hiddenHomeModules` independently of module order. Process rankings refresh roughly every three seconds while a supported local detail is visible. The local Dashboard can search the current sample by process name or PID, including processes outside the visible ranking. The Dashboard keeps up to 15 minutes of process and application history in local memory and clears it when leaving the System tab. Grouped values sum available member readings. macOS groups by the enclosing application bundle, while Windows and Linux use available parent process relationships. These are estimates, not per-session attribution. AI activity comes from the existing device and session data independently of hardware readings. No chart extends the last value over a missing interval. The desktop keeps up to 900 local samples in memory. Opening a chart does not backfill time when no surface or publisher requested readings.

Linux network totals prefer device-backed interfaces to avoid counting VPN, VLAN and bond traffic twice. Virtual-only environments use interface names to exclude common overlays when another link is available.

Memory is an OS-specific estimate. macOS uses wired, compressed and internal pages less purgeable pages, Windows uses total minus free physical memory and Linux uses MemAvailable where available. GPU and disk counters depend on OS and driver support. macOS reads the first IOAccelerator and block driver totals, which can include virtual storage. On Windows, each adapter is as busy as its busiest engine. Linux reads available DRM busy counters and whole-device diskstats. The GPU tile and the Hub reading carry the busiest adapter. Device information lists every adapter on Windows (D3DKMT) and Linux (DRM cards named from the PCI ID database) with its own load and memory, because Electron's GPU info names only the adapter Chromium renders with, often the integrated one on hybrid laptops. Complete Electron GPU info and NVML wake a runtime-suspended discrete GPU, so neither is used where the adapter list exists, and a runtime-suspended Linux card is not read. Windows lists processes through one `NtQuerySystemInformation` call, as Task Manager does; PDH `Process(*)` instances repeat image names without a unique suffix and cannot identify every PID. Per-process CPU follows each OS's own monitor: one logical core is 100% on macOS and Linux, and the whole machine is 100% on Windows, as in Task Manager. Windows per-process read and write are I/O, including reads served from the file cache, so they are labeled as I/O rather than disk activity. Per-process GPU comes from accelerator client GPU time on macOS, per-process GPU engine counters on Windows and DRM fdinfo on Linux, where only the user's own processes are visible; the column is hidden when the OS reports none. Restricted or exited processes may be absent.

Application names and icons come from the enclosing bundle on macOS, the executable's file description and icon on Windows, and the matching desktop entry on Linux. Live executable lookups check the sampled start time to avoid assigning a reused PID’s new app to the earlier process. Processes without a match keep their process name and a generated mark. The local Dashboard starts a dedicated sensor worker on demand and displays the latest available reading without waiting for it. The worker stops after 15 seconds without a request. Slow sensor reads cannot block counters, process lookups or publication. On Apple Silicon, temperature, power and frequency come from undocumented SMC and IOReport interfaces through koffi. Windows reads RAPL package power from the Energy Meter counters, the actual CPU frequency and each adapter's temperature, clock and fan from D3DKMT performance data without elevation; CPU temperature needs a kernel driver and is not shown. A sleeping discrete GPU keeps reporting its last temperature, so an adapter whose 3D engine has no clock range is shown as asleep. Linux reads the CPU package temperature from hwmon, frequency from cpufreq and GPU hwmon sensors; RAPL power is root-only.

Sharing is opt-in per Hub URL and device ID. The desktop sharing control submits the target shown when it was enabled. If the target has changed, the control refreshes without granting consent to the new target. Settings can also revoke saved approval while the approved Hub is disconnected. Revocation cancels pending uploads, including requests waiting for the session proxy. Changing the binding or closing the monitor cancels both uploads and fleet reads. See [live system readings](../API.md#put-apisystem-and-get-apisystem) for authentication and retention. It does not enable token uploads or iCloud publication. Only aggregate measurements cross the network. Local process details are never part of a device snapshot. When a local sample fails, Fleet can still show remote readings and marks this device unavailable.
