---
name: Token Monitor for iOS
description: Measured instruments for usage and quota headroom, in native iOS chrome.
rounded:
  card: "24pt"
spacing:
  screen: "16pt"
  section: "28pt"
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

A read-only companion for reading measured use, cost and quota headroom. The desktop app defines the information: which readings exist, what they mean and how accounts and windows relate. iOS conventions define everything else: navigation, controls, type and accessibility. When the two disagree on form, iOS wins; when they disagree on meaning, desktop wins.

Numbers carry the screen. Everything around them stays quiet.

## Materials

**Glass belongs to bars and controls; content is opaque.** This follows Apple's guidance for Liquid Glass and avoids blending a blur behind every scrolling card. Tab bar, navigation bar, toolbar buttons and the bar-hosted period control get system glass by using system components. Never apply `glassEffect` or a material to content.

- The canvas is `DesignTokens.canvas` (`systemGroupedBackground`). Cards are `SurfaceCard` on `DesignTokens.surface`, without borders or shadows, so they match the system's inset grouped lists.
- The Overview headline and a session's heading sit on the canvas with no card. One element per page may do this.
- The Live Activity customizer is the exception: its phone preview imitates the system host's glass because that is what it depicts.
- The Lock Screen Live Activity exposes ActivityKit's own host material. Do not paint over it.

## Colors

Semantic system colors, plus the few tokens in `DesignTokens`.

- **Vendor color appears only on meters, chart segments and the legend that names them.** Provider and tool marks, names and values stay monochrome. Colors, names and marks come from the generated vendor catalog, never from a literal.
- `usage` is for totals that have no vendor of their own: devices, projects, months, and charts whose Hub sends no split by tool.
- Quota values turn `warning` at 15% or less remaining and `critical` only when nothing remains.
- Pair status color with text or a symbol.

## Typography

System text styles throughout. `rowTitle` and `rowValue` are the two row weights; captions carry supporting detail. The Overview total is the only custom size, scaled relative to large title. Measured values use monospaced digits. Totals show the exact number, as desktop does; compact forms are for secondary readings. Within a reading the number leads and its words stay small.

At accessibility sizes, paired values stack instead of shrinking.

## Layout

Two kinds of page, and no third:

- **`CardPage`** for pages composed of different blocks (Overview, Limits, Insights, the Live Activity customizer). Sections are a `PageSection`: a title above one or more cards. A section title that leads somewhere is itself the link and shows a chevron.
- **`List` / `Form`** with the system's inset grouped style for uniform rows and settings (Sessions, breakdowns, Projects, Devices, Subscriptions, Settings).

Content is capped at `readableWidth`. Root tabs use `.inlineLarge` titles; pushed pages use inline titles.

### Choosing a period

Seven periods do not fit one control, so `PeriodBar` shows four scopes — day, week, month and total — as a native segmented control under the navigation bar. A scope holds up to two variants, such as This week and Last 7 days. The segment is named after the variant in use, and the date line under the control names the exact days and offers the other one. Every page that depends on a period uses this pair; do not add another period control. Accessibility sizes use a menu, because segments ignore Dynamic Type.

## Components

- **`UsageRow`** is the row for every usage list: mark, title, quiet detail, value and a meter ranked against the largest row. Tools, models, sessions, devices, projects and months all use it. Extend it rather than writing a new row.
- **`UsageMeter`** draws every bar. An unknown value draws a track without a fill; a nonzero value is always visible.
- **`UsageBarChart`** draws every calendar chart, stacked by tool with a dashed average of the finished days. `UsageComposition` decides which tools it names and `UsageLegend` reads their values; four fit, so a longer list folds into Other. Bars outside the selected period recede, a missing day stays empty, and scrubbing replaces the caption and legend readings until the finger lifts.
- **`ProviderLimitCard`** groups a provider's accounts. Keep the supplied account and window order: primary Session and Weekly windows sit side by side, and Monthly or additional pools take a full row. Overview uses the denser `LimitSummaryRow`, one line per window.
- **`LimitMeter`** adds the pace tick to a quota meter. Explain it once, in the page footer.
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
- Freshness is an exception report: caption a quota only when it is old, and put the latest update in the page footer.
- Quota window names (`Session`, `Weekly`) stay in English, as on desktop Home. Their readings are localized in the app; widgets and Live Activity keep the short English forms, which their fixed slots are sized for.

## Widgets and Live Activity

Views live in `Shared/` and compile into both targets, so every preview in Settings is the real thing.

- **Widgets:** the gallery offers Liquid Glass, Transparent and Solid with the same options; only Solid supports the Lock Screen. A SwiftUI material on the glass kind would hide the host surface. Small shows one dominant reading, medium a pair, large the fullest list that fits. Quota headers put identity first, plan last and freshness beneath. Explicit per-widget choices override the shared defaults.
- **Live Activity:** each surface pairs an appearance with a data source resolved on the device. Compact readings are 14pt semibold so the island never outweighs the clock, and slots hug their content. Do not repeat the app name on the Lock Screen. Reduce Motion, Always On and stale content hold the waveform still.

## Accessibility

Support light and dark appearance, Dynamic Type, VoiceOver, Reduce Motion and Reduce Transparency. Combine a row into one VoiceOver element, give charts and the heatmap an adjustable reading, and keep hit targets at 44pt. Gestures inside a page must not capture its scroll.
