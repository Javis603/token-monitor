---
name: Token Monitor for iOS
description: Measured instruments for usage and quota headroom, in native iOS chrome.
rounded:
  card: "24pt"
  compact: "16pt"
spacing:
  screen: "20pt"
  section: "24pt"
  card: "16pt"
components:
  surface-card:
    rounded: "{rounded.card}"
    padding: "{spacing.card}"
  control:
    height: "44pt"
---

# Design System: Token Monitor for iOS

## Overview

**Creative North Star: "Measured instruments"**

A polished native companion for reading measured use, cost and quota headroom. The incumbent desktop quota screenshot defines the information density and account/window relationships; native iOS conventions define navigation, controls and accessibility. This is the established visual world, with no separate invented composition or concept.

The dashboard leads with the exact token total and cost for the selected device and period. A separate live velocity card shows the current rate. Account quotas and activity history follow.

**Key Characteristics:**

- Dense desktop quota semantics within native iOS chrome.
- Semantic monochrome provider marks and text; vendor color on quota meters.
- Glass dashboard cards in responsive bands, with a single column at accessibility text sizes.
- Measured zero, missing data and stale readings remain distinguishable.

## Colors

Use the live SwiftUI/UIKit semantic palette. Appearance-dependent colors are intentionally described here rather than converted into fabricated fixed CSS swatches in frontmatter.

### Primary

`DesignTokens.accent` is `Color.blue`, the shared action and selection accent. It is independent of provider identity. `critical` and `warning` use `Color.red` and `Color.orange` for status where applicable; pair status with readable text or symbols.

### Neutral

The canvas uses the pale blue light and ink dark tokens in `DesignTokens`. Primary readings and template provider icons use `.primary`; labels, plan, reset and freshness metadata use `.secondary`. The Overview summary uses native regular Liquid Glass; enclosed fallback surfaces use `secondarySystemGroupedBackground` and a thin semantic separator border.

**The Meter Color Rule.** Provider tint belongs to quota bars and their tracks. Keep provider icons, names and numeric readings monochrome; source vendor colors from the existing presentation helpers, without introducing a second palette. Stale Activity progress uses a secondary foreground.

## Typography

Use the system font and semantic SwiftUI text styles for titles, body and metadata. The dashboard uses an inline navigation title, with the Token Monitor mark on the leading side and Hub refresh on the trailing side. Limits, Sessions, Insights and Settings use an intrinsic title in the native navigation bar. Pushed destinations retain native back navigation. Section headings use headline or semibold title styles. Caption and footnote styles distinguish supporting information.

Overview opens directly into the dashboard. Its device selector, usage period and Overview/Trends switch sit above the scrolling content and remain available while reading the cards. The controls reflow with the window, using a single compact row in short landscape windows. Trends provides its own chart range. Pull to refresh the displayed data. When there is no snapshot, show the Hub connection state and its settings action.

Dynamic Type determines layout, not just font size. Accessibility sizes stack paired metrics, account metadata and quota windows; maintain readable labels and VoiceOver grouping rather than shrinking the whole interface.

## Layout

Use native points for spacing and shapes. The dashboard aligns its controls with the card edges and reduces the horizontal inset in compact windows. Other root pages use the screen padding in `DesignTokens`. Native tabs and per-tab navigation stacks provide the persistent frame.

Page composition stays local to its surface:

- **Overview.** In a wide window the token summary sits alongside live velocity, with both cards at the same height. The activity chart sits beside quotas. Narrower windows give the activity chart a full row, and compact widths stack the cards. Lifetime statistics precede the work and attribution panels. The work panel can show sessions, running sessions, workspaces or devices.
- **Limits:** provider groups, divided account sections with plan and freshness, paired Session/Weekly windows when present. Keep the supplied account/window order and stack windows at accessibility sizes. Monetary balances remain distinct from percentages.
- **Insights:** lifetime readings lead into yearly activity and daily trend, preserving the original iOS reading order. Distinct metric icons aid scanning; the chart owns its compact token/cost selector. Monthly history follows the trend directly. Selected-period tool and model breakdowns belong to Overview; Insights focuses on historical activity and trends.

Settings → Customize → Usage Dashboard controls the visibility of live velocity and quotas and the number of rows shown in dashboard previews. These choices stay on the device. Quota monetary windows retain their provider's original currency, including Widget quota readings. The regional display-currency preference applies to converted usage costs. Antigravity group headings sit close to their paired windows while separate groups retain a clear gap.
- **Sessions and Settings:** Sessions is a root tab with its own navigation stack, today/month selector and bounded authenticated summaries. Settings starts with Hub, then a dedicated compact system-surface section with two native destination rows showing Live Activity and Widgets, their purpose and current status. Full previews and the Activity enable toggle stay inside their customizers; display and information forms follow. Missing Widget configuration results stay unknown; illustrative previews are labelled. The Live Activity entry distinguishes off, active, waiting and errors; its customizer explains local versus remote updates. Destination rows summarize current values and stack those values at accessibility sizes. Provider visibility rows use 44pt touch targets without additional vertical row insets; a native Edit button reveals reordering. Explain that display controls affect this iPhone rather than Hub collection, and expose the installed version/build and project support links in About.

Do not turn these page sequences into a rule that every screen needs the same panel composition. Native navigation and accessibility take precedence over reproducing desktop dimensions.

## Elevation & Depth

`SurfaceCard` applies native regular `glassEffect` after layout, without a custom blur or shadow, to the existing reading cards. Preserve that glass treatment across the summary and other card content. Reduce Transparency uses the opaque semantic fallback. Native tab/navigation chrome and actions retain system-owned materials. `AppActionStyle` uses the native glass-prominent style when available and permitted, with bordered-prominent fallback for Reduce Transparency.

**The Host Material Rule.** The Lock Screen Live Activity exposes ActivityKit's system host glass through clear `activityBackgroundTint`, as in the user's pingdotgg/t3code reference. Reduce Transparency uses the host default tint. The app's Settings preview uses native `glassEffect` with an opaque accessibility fallback; it is an illustrative simulation, not the host itself. Dynamic Island keeps its native black surface.

## Shapes

Cards use the existing continuous native rounded rectangles; compact shapes follow the compact radius token. Quota meters use capsules. Native controls retain their platform silhouettes. The Settings Activity preview's larger enclosure is surface-specific, not a new global card radius. No decorative frame or custom glass shell is needed around the readings.

## Components

- **SurfaceCard / DesignTokens:** tokenized padding/radius, native regular glass for reading cards, and an opaque semantic fallback. Preserve light/dark adaptation and Reduce Transparency.
- **Overview quotas.** The dashboard shows a compact preview of current Hub accounts with a link to the full Limits page.
- **Dashboard summary.** Show the exact token count, cost, active time, messages and token breakdown for the selected scope. The cache hit percentage uses classified input. Show missing readings as a dash. The adjacent live velocity card shares the summary card’s height when they sit side by side.
- **ProviderLimitCard / LimitWindowRow:** provider heading, divided account sections, per-account plan/status/freshness, and paired quota windows. Names and plans share the first text baseline; provider marks occupy a separate leading overlay so artwork does not shift that baseline. Each window relates its label, monochrome value, tinted meter and reset/detail text; combine those for VoiceOver. Missing values use an explicit unknown reading, never a fabricated zero or full meter.
- **InsightStatsGrid / InsightMetricCard:** two aligned columns of lifetime readings, with colored semantic SF Symbols and stronger emphasis on total tokens/cost. Accessibility sizes use one column; absent readings remain unknown.
- **InsightTrendCard / UsageTrendChart:** pale blue monotone curves, subtle area fill, no grid or vertical axis, and three aligned date labels. A compact selector beside the daily chart controls tokens/cost. Native chart selection shows the actual nearest available day's date and value, with an indicator and bounded annotation. Peak, period and favorite-model metadata preserve context. Yearly activity stays independent of the chart's metric, with a light blue intensity ramp and month labels above it. Its dense grid is visual; an expandable summary exposes the native date picker and selected reading in a 44pt control row. Keep period context and empty states explicit.
- **BreakdownItem / BreakdownDetailView:** icons, names and token readings share the first text baseline; percentages and cost occupy their own aligned secondary row. Accessibility text stacks measured values beneath the name.
- **Navigation / forms / actions:** use native TabView, NavigationStack, pickers, Form and button styles. Five root tabs — Overview, Limits, Sessions, Insights and Settings — use native Liquid Glass chrome with icon-only labels and localized accessibility names. Their preserved vector template assets use the Desktop house, gauge and settings artwork plus Lucide messages-square for Sessions and chart-no-axes-combined for Insights; Outline strokes render at 2.1pt independently of artwork scaling; per-silhouette optical sizing balances the enclosed house with the open gauge and trend, while the filled Limits gauge keeps its silhouette. Sessions deep links, including the older Overview/sessions path, select the Sessions tab. Settings communicates truthful local/remote Activity status.
- **TokenMonitorActivityWidget / Shared/ActivityViews:** ContentState v4 carries data only (usage, the recent tool's share, up to eight quota records, running agents) with null fields omitted for the 4 KB push budget; `LiveActivityLayout` lives in the app group and the extension reads it at render time. As in the desktop menu bar, each surface pairs an appearance with a data source — an automatic condition (lowest remaining, most recently used) or a named AI tool, an account, a quota window preset, remaining or used, a period and a tool scope — resolved on the device; the layout's named providers and accounts are registered so the Hub sends them. Colour, type and wording stay fixed by this system: monochrome marks, names and readings, vendor colour only on rings and meters, and the Limits screen's `99% left` / `Reset 1h 52m`. Compact slots hug their content with no fixed frames. Hierarchy puts weight on numbers and keeps words quiet: compact readings are 14pt semibold with 10pt units and a 22pt ring with a clearer centre mark, so the island never outweighs the status-bar clock. Expanded and Lock Screen type retains its original scale. The Settings customizer follows the user's reference: a swipeable four-page stage (compact, beside another activity, expanded, Lock Screen) showing a short top crop of an iPhone — one continuous thin rim, an even black bezel and matching screen corners, fading into the page. Page indicators make the four previews discoverable, and the Lock Screen preview shows the activity without an illustrative clock or date; tapping either side of the compact island selects that slot with a thin arc around its end and floats a glass Edit | Delete capsule beneath it. Option tiles are black squircles with a quiet shadow, and the one in use carries a letter badge (L, R, M, E, L) before its caption rather than an outline. Edit opens the data source as a native form sheet showing only the rows the chosen appearance uses. Wide tiles lay out at device width and scale down, keeping phone proportions. The same shared views render the running activity and every preview. Compact and expanded Dynamic Island stay native-black compositions; the Lock Screen keeps a clear background tint for host glass. Automatic session summaries follow the macOS Notch: 21pt neutral tool marks overlap by 9pt before the camera gap; after it, one running session shows five custom bars with the desktop's silhouette, rendered from a bundled frame font. Multiple tools use the desktop's mixed-count gradient, and waiting sessions use its warm outlined conversation badge on a tinted 5pt-radius backing. These activity readings are the exception to the otherwise neutral reading text. Both previews and system Live Activities use system-updating stopwatch text with hundredth-second precision and the bundled digit-pair frame font. The hundred poses sample the desktop heights and phase offsets over a one-second cycle, rather than its 1.05-second CSS cycle. The system owns updates; no preview-only render loop or periodic push is used. This use of time text as artwork is a workaround whose cadence remains subject to iOS throttling. The extension registers the font from the containing app before rendering; the clock text uses a finite 250pt canvas before its last 25pt glyph is cropped. Reduce Motion, reduced luminance and stale state keep the bars still.
- **Widgets:** Home Screen gallery entries offer Liquid Glass, Transparent and Solid with the same content configuration; only Solid supports Lock Screen accessories. Solid uses the removable semantic system background. Transparent and Liquid Glass both use a clear SwiftUI container so the extension-only descriptor bridge can own the host: transparent uses a clear hole, and Liquid Glass uses the host material style. setTransparent: forces that material style, so the bridge applies the explicit style last. A SwiftUI material on the glass kind covers that host surface and reads as a solid card. `.containerBackground(.clear)` alone does not expose wallpaper in normal full-color appearance. The bridge is private API, may stop working after an OS change, and is not suitable for App Store submission without a distribution decision. If the descriptor contract is absent, WidgetKit retains an opaque host. The view layer is decoupled from the intent: `TokenMonitorWidgetEntry` stores already-resolved content, period, provider, toggles and ink, with intent mapping in a widget-only file, so Settings → Widgets renders the real `TokenMonitorWidgetView` at each family's true size — live from the stored Hub snapshot, or the sample snapshot — while defaults edit below it. Usage and activity widgets open with the same header (13pt mark or glyph, quiet caption title, freshness trailing: a stale badge, or a compact `5m`/`3h`/`2d` age when update time is shown). Small widgets pair one dominant token, `82% left` or today reading with a capsule daily-bar series, a compact second quota window, or the activity grid; medium adds a top-3 tools column with share capsules, two equal quota columns, or a full-width compact activity calendar with a two-stat sidebar alternative; large adds cache hit/output/average-speed stats, 14-day bars and Tools | Models columns for usage, a height-fitting list of complete provider/account blocks for limits, and two chronological half-year calendar strips for activity. The activity grid is GitHub-style week columns ending at the current week with Desktop maximum-relative heat levels (25/50/75 percent thresholds), stable across widget sizes and month captions below the grid. Missing days stay visibly distinct from measured zero in bars and cells, quota meters carry the provider tint, readings stay monochrome, provider artwork is desaturated in accented mode, quota vocabulary stays fixed desktop English (`82% left`, `Reset 1h 52m`), and accessibility sizes keep only the main reading and its label. Accessory layouts remain purpose-built and update timing is subject to platform budgets.

## Do's and Don'ts

### Do:

- **Do** preserve desktop account grouping and paired window meaning while adapting density to native iOS.
- **Do** support light/dark appearance, Dynamic Type, VoiceOver, Reduce Motion and Reduce Transparency.
- **Do** distinguish measured zero, missing readings, stale content and illustrative preview data.
- **Do** keep the current Hub's last received readings visible offline and clear prior-Hub readings when the destination changes.

### Don't:

- **Don't** tint provider icons, names or quota values with vendor colors.
- **Don't** repeat the Token Monitor headline in Lock Screen Live Activity content or paint a custom material over the system host glass.
- **Don't** imply source freshness from a transport timestamp alone or promise immediate Widget/Activity updates.
- **Don't** retrieve session transcripts, present previews as live readings, or canonize isolated clipping, spacing or simulator-rendering defects as design rules.

<!-- Native source of truth: TokenMonitor/App/AppShellView.swift; TokenMonitor/DesignSystem/SectionHeader.swift; TokenMonitor/DesignSystem/{DesignTokens,SurfaceCard}.swift; TokenMonitor/Features/Dashboard/{UsageDashboardView,DashboardSummary}.swift; TokenMonitor/Features/Limits/{ProviderLimitCard,LimitWindowRow}.swift; TokenMonitor/Features/Insights/InsightTrendCard.swift; Widgets/TokenMonitorActivityWidget.swift; Widgets/{TokenMonitorWidgetView,WidgetUsageLayouts,WidgetLimitLayouts,WidgetActivityLayouts,WidgetAccessoryLayouts,WidgetComponents,WidgetActivityModel}.swift; Shared/ActivityViews.swift; TokenMonitor/Features/Settings/{LiveActivityCustomizerView,WidgetSettingsView}.swift. -->

Sessions uses a two-segment Today/Month control and a native menu at narrow or accessibility sizes. Empty states fill and center within the available safe area, distinguish connection failures from an empty selected period, and allow switching from an empty Today to Month. Root-tab selection uses light selection feedback. Informational popovers share a plain 44pt dismissal button aligned with the title row, above any subtitle or reset count.

Sessions groups Cursor Grok Bot activity and source-tagged Codex Auto Review runs like Desktop, orders groups by their latest activity, and expands their constituent summaries inline. It resolves Grok Bot identity from source session IDs/models across supplied periods before applying display aliases. The list and expanded groups scroll continuously without manual paging.

Reading pages retain their snapshot through brief reconnects without adding a connecting row. After three seconds without recovery following a failure, one offline notice appears and stays unchanged across retry attempts until new data arrives. Initial connection and destination changes retain their full-page loading/error states.


Widget customization keeps shared defaults in Settings → Widgets: content, usage period, quota provider, medium quota rows/columns, medium activity chart/summary, reset time, cost, freshness and text contrast. Explicit per-widget intent values keep precedence; new widgets default to App Default for contrast, while old explicit contrast choices remain valid. Background kind and family stay on the Home Screen. Only relevant fields appear when an explicit content kind is chosen in Edit Widget. Live Activity data-source pickers are inline below the appearance gallery, with explicit left/right selection for the compact island; the preview's Edit shortcut uses the same controls.


Quota widgets use the Desktop header hierarchy: provider/account identity leading, Plan Label trailing, then that account's own Updated line or stale warning below. Repeated providers share a heading; multi-account labels are masked in the App Group snapshot before crossing to Widgets. Older snapshots fall back to numbered accounts. Small focuses on one account, with the complete headline in one attributed text layout so the percent sign is inside the text bounds rather than a separately accented terminal glyph. Medium shows two account columns when available, or expands a single account's windows and centers that complete group vertically. Large keeps Desktop account order and chooses the fullest complete list that fits the host height, with a remaining-count link when necessary. A lone account uses enlarged windows throughout the large family. An explicit provider scopes the list to all of its accounts; automatic mode keeps all providers in the saved order on larger families and reserves most-constrained selection for the small headline. Session/Weekly labels remain verbatim and unknown supplied windows retain their dash reading.
