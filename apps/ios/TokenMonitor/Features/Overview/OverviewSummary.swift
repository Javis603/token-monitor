import SwiftUI

/// The page's headline: the period's total, what it cost and its rates.
struct OverviewSummary: View {
    @Environment(AppPreferences.self) private var preferences
    @Environment(TokenMonitorStore.self) private var store
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.locale) private var locale
    @ScaledMetric(relativeTo: .largeTitle) private var totalSize = 40.0

    private var period: UsagePeriod { store.currentPeriod }
    private var stacked: Bool { dynamicTypeSize > .xLarge }

    var body: some View {
        @Bindable var store = store
        SurfaceCard {
            VStack(alignment: .leading, spacing: 10) {
                VStack(alignment: .leading, spacing: 6) {
                    PeriodVariantMenu(selection: $store.selectedPeriod)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.secondary)
                    total
                    let layout = stacked
                        ? AnyLayout(VStackLayout(alignment: .leading, spacing: 12))
                        : AnyLayout(HStackLayout(spacing: 8))
                    layout {
                        cost
                        if preferences.showsLiveTokenRate {
                            if !stacked { Spacer(minLength: 0) }
                            LiveSpeedLabel()
                        }
                        if store.stats?.allSourcesStale == true {
                            Label("Usage data is stale", systemImage: "clock.badge.exclamationmark")
                                .font(.caption)
                                .foregroundStyle(DesignTokens.warning)
                        }
                    }
                }
                UsageSummaryMetrics(key: store.selectedPeriod, period: period)
            }
        }
    }

    private var total: some View {
        Text(period.totalTokens.map(MetricFormatter.exactTokens) ?? "—")
            .font(.system(size: totalSize, weight: .semibold))
            .monospacedDigit()
            .kerning(-0.5)
            .lineLimit(1)
            .minimumScaleFactor(0.4)
            .contentTransition(reduceMotion ? .identity : .numericText(value: period.totalTokens ?? 0))
            .animation(reduceMotion ? nil : .snappy(duration: 0.3), value: period.totalTokens)
            .accessibilityLabel("Total tokens")
            .accessibilityValue(period.totalTokens.map(MetricFormatter.exactTokens) ?? String(localized: "No data", locale: locale))
    }

    private var cost: some View {
        Text(MetricFormatter.historyCostFromUSD(period.costUsd, unpricedTokens: period.unpricedTokens,
                                                currency: preferences.currency))
            .font(.title3)
            .foregroundStyle(.secondary)
            .monospacedDigit()
            .lineLimit(1)
            .minimumScaleFactor(0.6)
            .accessibilityLabel("Total cost")
            .accessibilityValue(MetricFormatter.historyCostFromUSD(period.costUsd, unpricedTokens: period.unpricedTokens,
                                                                   currency: preferences.currency, spokenIn: locale))
    }
}

struct UsageSummaryMetrics: View {
    @Environment(TokenMonitorStore.self) private var store
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var showsCacheNote = false
    let key: UsagePeriodKey
    let period: UsagePeriod

    var body: some View {
        let activity = store.currentHistory.activity(
            for: key, usedToday: (store.displayPeriod(.today).totalTokens ?? 0) > 0
        )
        if activity != .init() || period.cacheHitPercent != nil {
            let layout = dynamicTypeSize > .xLarge
                ? AnyLayout(VStackLayout(alignment: .leading, spacing: 14))
                : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 10))
            Divider()
            layout {
                if let messages = activity.messages {
                    MetricCell(title: "Messages", value: MetricFormatter.tokens(messages),
                               accessibleValue: MetricFormatter.exactTokens(messages))
                }
                if let time = activity.activeTimeMs {
                    MetricCell(title: "Active time", value: MetricFormatter.hoursAndMinutes(milliseconds: time))
                }
                if period.cacheHitPercent != nil { cacheHitRate }
            }
            .onChange(of: key) { showsCacheNote = false }
        }
    }

    @ViewBuilder private var cacheHitRate: some View {
        let cell = MetricCell(title: "Cache hit rate", value: period.cacheHitPercent.map(MetricFormatter.percent))
        if period.cacheHitUsesPartialData {
            Button { showsCacheNote = true } label: {
                HStack(alignment: .top, spacing: 3) {
                    cell
                    Image(systemName: "info.circle").font(.caption2).foregroundStyle(.secondary).accessibilityHidden(true)
                }
                .frame(minHeight: DesignTokens.controlHeight)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityHint("Cache hit rate uses classified data only.")
            .popover(isPresented: $showsCacheNote) {
                Text("Cache hit rate uses classified data only.")
                    .font(.footnote)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(16)
                    .frame(idealWidth: 260, maxWidth: 280, alignment: .leading)
                    .presentationCompactAdaptation(.popover)
            }
        } else {
            cell
        }
    }
}
