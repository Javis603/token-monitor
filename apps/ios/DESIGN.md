---
name: Token Monitor for iOS
description: Measured instruments for usage and quota headroom, in native iOS chrome.
rounded:
  card: "24pt"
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

A read-only companion for reading measured use, cost and quota headroom. The desktop app defines the information: which readings exist, what they mean and how accounts and windows relate. It also defines how those readings look: a quota, a usage row or Live Flow should be recognizable from one to the other, so change a shared reading on both or on neither. iOS conventions define the rest: navigation, controls, type and accessibility.

Numbers carry the screen. Everything around them stays quiet.

## Materials

Use one regular Liquid Glass surface per `SurfaceCard`; `CardPage` groups them in one `GlassEffectContainer`. This is a deliberate departure from Apple's guidance, which reserves the material for controls and navigation. Keep section navigation outside the glass surface. Keep rows, meters and charts on their card’s surface. Navigation and tab bars use the system appearance.

- Keep `DesignTokens.canvas` flat. With Reduce Transparency enabled, cards use `DesignTokens.surface` with a hairline. `PageList` and `PageForm` retain their opaque inset grouped rows.
- Overview groups the date menu, total, cost, live rate and supporting metrics in one card. Keep the period picker in the toolbar. The session detail heading sits directly on the canvas.
- The Live Activity settings preview imitates the system host's glass because that is what it depicts.
- The Lock Screen Live Activity exposes ActivityKit's own host material. Do not paint over it.

## Colors

Semantic system colors, plus the few tokens in `DesignTokens`.

- **Vendor color appears only on meters, chart segments, Live Flow's links and light, and the legend that names them.** Provider and tool marks, names and values stay monochrome. Colors, names and marks come from the generated vendor catalog, never from a literal.
- `usage` is for totals that have no vendor of their own: devices, projects, months, and charts whose Hub sends no split by tool.
- Quota values turn `warning` at 15% or less remaining and `critical` only when nothing remains.
- Pair status color with text or a symbol.

## Typography

System text styles throughout. `rowTitle` and `rowValue` are the two row weights; captions carry supporting detail. The Overview total is the only custom size, scaled relative to large title. Measured values use monospaced digits. Totals show the exact number, as desktop does; compact forms are for secondary readings.

At accessibility sizes, paired values stack instead of shrinking.

## Layout

Two kinds of page, and no third:

- **`CardPage`** for pages composed of different blocks (Overview, Limits, Insights, Live Activity settings). Sections are a `PageSection`: a title above one or more cards. For previews, the entire heading opens the collection. Place a secondary chevron beside the title and reserve the trailing edge for status. Keep the tap target at least 44 pt tall.
- **`List` / `Form`** with the system's inset grouped style for uniform rows and settings (Sessions, breakdowns, Projects, Devices, Subscriptions, Settings).

Content is capped at `readableWidth`. Root tabs use `rootHeader`: one row with a compact title, or desktop's `Σ.` on Overview, and the page's controls beside it. The tab bar shows icons only; each keeps its title for VoiceOver. Do not give a root tab a large title or a second row of chrome. Pushed pages use inline titles.

### Choosing a period

Seven periods do not fit one control, so `PeriodPicker` shows four scopes — day, week, month and total — as a native segmented control. A scope holds up to two variants, such as This week and Last 7 days. The segment is named after the variant in use, and `PeriodVariantMenu` names the exact days beside the reading and offers the other one. Use this pair when a period applies to the entire page. In Insights only Attribution follows the shared period, so its menu sits inside that card. The summary and Live Flow stay on today and the trend has its own range. Root tabs hold the picker in the toolbar, and pushed pages place it under the title with `periodBar`. Accessibility sizes use a menu, because segments ignore Dynamic Type.

## Loading

Show a static `LoadingSkeleton` only while waiting for the first Hub snapshot or subscription document. Overview follows the saved section order and visibility. Keep existing readings during refresh. Returning to the foreground should not insert a card or move content. For a persistent connection failure, show a compact inline status with details and a retry action. Local settings are available immediately.

## Components

- **`UsageRow`** is the row for every usage list: mark, title, quiet detail, value and a meter ranked against the largest row. Tools, models, sessions, devices, projects and months all use it. Use its full-width footer for session activity and context so the gauge can move below the activity at narrow widths. Overview uses compact session rows with the tool, live state and token count.
- **`UsageMeter`** draws every bar. An unknown value draws a track without a fill; a nonzero value is always visible.
- **`CompositionBar`** splits today’s usage by token component and a Live Flow project by tool.
- **`LiveSpeedLabel`** keeps its place while waiting for samples. Keep the speed line monochrome and reserve the green status dot for running sessions. Only the plot needs a frame clock during a transition. Respect Reduce Motion.
- **Live Flow** switches to grouped rows for VoiceOver and text sizes above XL. Preserve the destinations and describe the relationships between devices, projects or tools, and sessions.
- **`LiveFlowView`** links devices, projects and sessions, with desktop's timing and pulse shape in `FlowPulse`. Only links with a running or waiting session carry light. It holds the most active few, falls back to tools when no session names a project, and stands still under Reduce Motion. One `Canvas` draws all of the light, and it stops when the block leaves the screen; keep per-frame work out of the cards.
- **`ActivityHeatmap`** shows calendar days in a flat grid. Tokens and cost use the same intensity scale as desktop. Keep the visible window's active days separate from lifetime counts, which require complete history.
- **`UsageBarChart`** draws every calendar chart, stacked by tool with a dashed average of the finished days. `UsageComposition` decides which tools it names and `UsageLegend` reads their values; four fit, so a longer list folds into Other. Bars outside the selected period recede, a missing day stays empty, and scrubbing replaces the caption and legend readings until the finger lifts.
- **`ProviderLimitCard`** groups a provider's accounts. Keep the supplied account and window order: primary Session and Weekly windows sit side by side, and Monthly or additional pools take a full row. Each window reads as it does on desktop: name and what is left on one line, the meter, then `Reset 2d 2h`, with freshness under the account's name. Overview groups the first few providers in one card. `LimitSummaryRow` aligns the reset countdown, meter and percentage across accounts. Monetary readings, long rows and accessibility sizes use the full window layout. Keep stale notices visible and leave routine update times on Limits.
- **`LimitMeter`** draws a quota. Windows longer than a day recede slightly behind the session.
- **`SettingsLabel`** is the only place for a colored icon tile. Elsewhere symbols are monochrome.
- **`AgeText`** shows how old a reading is and changes by the minute. Do not use a ticking relative date.
- **Popovers** share `PopoverHeader`.

Order-and-visibility editors are a list of toggles that reorders by touch and hold. They need no Edit mode.

## Reading states

- Measured zero, missing, stale and sample readings must stay distinguishable. A missing value is a dash or left out, never a zero or a full meter. Leave out a secondary reading the source does not have; keep the dash where its absence is the answer.
- Message counts come from full history and stay unknown until it arrives. Average speed divides timed output by its own durations and is not the live rate. Cache hit rate uses desktop's classified-input denominator; when part of the split is unknown, an info mark explains it.
- Quota money keeps the provider's currency. The display currency applies to converted usage costs only.
- During a brief reconnect the page keeps its last readings. An offline notice appears after three seconds and stays until new data arrives. Changing Hub clears the previous Hub's readings.
- Never imply that a source is fresh because the Hub connection is, and never promise immediate Widget or Activity updates.
- **Some text is English in every language on purpose**, as on desktop: quota window names and readings (`Session`, `36% left`, `Reset 2d 2h`, `3 resets`, `Updated 5m ago`), session `calls` and `Cache 12m`, Overview's active time (`17h 36m`), and `tok/s`. Build these with `MetricFormatter` and `Text(verbatim:)`, and do not add them to the string catalog.

## Widgets and Live Activity

Views live in `Shared/` and compile into both targets, so every preview in Settings is the real thing.

- **Widgets:** the gallery offers Liquid Glass, Transparent and Solid with the same options; only Solid supports the Lock Screen. A SwiftUI material on the glass kind would hide the host surface. Small shows one dominant reading, medium a pair, large the fullest list that fits. Quota headers put identity first, plan last and freshness beneath. Explicit per-widget choices override the shared defaults.
- **Live Activity** follows the macOS session-only default. Compact shows tool icons and a waveform or count with a waiting badge. Expanded and Lock Screen show up to three and five conversations respectively, waiting first. Keep the total even when fewer rows fit at larger text sizes. Keep titles and project names private unless explicitly enabled. Reduce Motion, Always On and stale content hold the waveform still.

## Accessibility

Support light and dark appearance, Dynamic Type, VoiceOver, Reduce Motion and Reduce Transparency. Combine a row into one VoiceOver element, give charts and the heatmap an adjustable reading, and keep hit targets at 44pt. Gestures inside a page must not capture its scroll.
