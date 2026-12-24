import SwiftUI

/// The page's headline card: the period's total, what it cost and its rates.
struct OverviewSummary: View {
    @Environment(AppPreferences.self) private var preferences
    @Environment(TokenMonitorStore.self) private var store
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.locale) private var locale
    @ScaledMetric(relativeTo: .largeTitle) private var totalSize = 40.0
    @State private var showsCacheNote = false

    private var period: UsagePeriod { store.currentPeriod }

    var body: some View {
        @Bindable var store = store
        SurfaceCard {
            VStack(alignment: .leading, spacing: 12) {
                VStack(alignment: .leading, spacing: 6) {
                    PeriodVariantMenu(selection: $store.selectedPeriod)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.secondary)
                    total
                    HStack(spacing: 8) {
                        cost
                        if preferences.showsLiveTokenRate {
                            Spacer(minLength: 0)
                            LiveSpeedLabel()
                        }
                        if store.stats?.allSourcesStale == true {
                            Label("Usage data is stale", systemImage: "clock.badge.exclamationmark")
                                .font(.caption)
                                .foregroundStyle(DesignTokens.warning)
                        }
                    }
                }
                metrics
            }
        }
        .onChange(of: store.selectedPeriod) {
            showsCacheNote = false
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
        Text(period.costUsd.map {
            MetricFormatter.currencyFromUSD($0, currency: preferences.currency) + ((period.unpricedTokens ?? 0) > 0 ? " + ?" : "")
        } ?? "—")
            .font(.title3)
            .foregroundStyle(.secondary)
            .monospacedDigit()
            .lineLimit(1)
            .minimumScaleFactor(0.6)
            .accessibilityLabel("Total cost")
            .accessibilityValue(period.costUsd.map {
                MetricFormatter.currencyFromUSD($0, currency: preferences.currency)
            } ?? String(localized: "No data", locale: locale))
    }

    /// How much was done, then how efficiently. Readings the period does not
    /// have are left out rather than dashed.
    @ViewBuilder private var metrics: some View {
        let activity = store.currentHistory.activity(
            for: store.selectedPeriod, usedToday: (store.displayPeriod(.today).totalTokens ?? 0) > 0
        )
        let speed = period.averageOutputTokensPerSecond
        let count = [activity.messages, activity.activeTimeMs, period.cacheHitPercent, speed].count { $0 != nil }
        if count > 0 {
            // Four captions do not fit one row, so amounts and rates get one each.
            let columns = dynamicTypeSize.isAccessibilitySize ? 1 : count == 4 ? 2 : count
            Divider()
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 10, alignment: .topLeading), count: columns),
                      alignment: .leading, spacing: 12) {
                if let messages = activity.messages {
                    MetricCell(title: "Messages", value: MetricFormatter.tokens(messages),
                               accessibleValue: MetricFormatter.exactTokens(messages))
                }
                if let time = activity.activeTimeMs {
                    MetricCell(title: "Active time", value: MetricFormatter.hoursAndMinutes(milliseconds: time))
                }
                if period.cacheHitPercent != nil { cacheHitRate }
                if let speed {
                    MetricCell(title: "Average speed", value: speed.formatted(.number.precision(.fractionLength(0...1))) + " tok/s")
                        .accessibilityHint("Average output speed for requests with reported timing in the selected period.")
                }
            }
        }
    }

    @ViewBuilder private var cacheHitRate: some View {
        let cell = MetricCell(title: "Cache hit rate", value: period.cacheHitPercent.map(MetricFormatter.percent))
        if period.cacheHitUsesPartialData {
            Button { showsCacheNote = true } label: {
                cell.overlay(alignment: .topTrailing) {
                    Image(systemName: "info.circle").font(.caption2).foregroundStyle(.secondary)
                }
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
