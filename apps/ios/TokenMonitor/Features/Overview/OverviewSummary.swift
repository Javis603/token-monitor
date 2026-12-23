import SwiftUI

/// The page's one headline: the period's total, what it cost, how it compares
/// with the days around it, and three rates. It sits on the canvas so the
/// number, not a box, carries the weight.
struct OverviewSummary: View {
    @Environment(AppPreferences.self) private var preferences
    @Environment(TokenMonitorStore.self) private var store
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.locale) private var locale
    @ScaledMetric(relativeTo: .largeTitle) private var totalSize = 46.0
    @ScaledMetric(relativeTo: .body) private var chartHeight = 104.0
    @State private var selectedBar: UsageBar?
    @State private var showsCacheNote = false

    private var period: UsagePeriod { store.currentPeriod }

    var body: some View {
        @Bindable var store = store
        VStack(alignment: .leading, spacing: 20) {
            VStack(alignment: .leading, spacing: 2) {
                PeriodVariantMenu(selection: $store.selectedPeriod)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(.secondary)
                total
                HStack(spacing: 8) {
                    cost
                    if store.stats?.allSourcesStale == true {
                        Label("Usage data is stale", systemImage: "clock.badge.exclamationmark")
                            .font(.caption)
                            .foregroundStyle(DesignTokens.warning)
                    }
                }
            }
            chart
            metrics
        }
        .padding(.horizontal, 4)
        .onChange(of: store.selectedPeriod) {
            selectedBar = nil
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
            .accessibilityLabel("Total cost")
            .accessibilityValue(period.costUsd.map {
                MetricFormatter.currencyFromUSD($0, currency: preferences.currency)
            } ?? String(localized: "No data", locale: locale))
    }

    @ViewBuilder private var chart: some View {
        let live = store.selectedPeriod == .allTime ? store.displayPeriod(.month) : store.displayPeriod(.today)
        let series = UsageBars.make(history: store.currentHistory, period: store.selectedPeriod, live: live)
        if !series.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .firstTextBaseline) {
                    if let selectedBar {
                        Text(UsageBarChart.label(for: selectedBar, unit: series.unit, locale: locale))
                        Spacer(minLength: 8)
                        Text(verbatim: reading(of: selectedBar)).foregroundStyle(.primary)
                    } else {
                        Text(series.title)
                        Spacer(minLength: 8)
                        Text("Peak \(MetricFormatter.tokens(series.bars.compactMap(\.tokens).max() ?? 0))")
                    }
                }
                .font(.caption)
                .monospacedDigit()
                .foregroundStyle(.secondary)
                UsageBarChart(bars: series.bars, unit: series.unit, selection: $selectedBar)
                    .frame(height: chartHeight)
            }
        }
    }

    private func reading(of bar: UsageBar) -> String {
        guard let tokens = bar.value(.tokens) else { return "—" }
        let cost = bar.value(.cost).map {
            " · " + MetricFormatter.historyCostFromUSD($0, unpricedTokens: bar.unpricedTokens, currency: preferences.currency)
        }
        return MetricFormatter.tokens(tokens) + (cost ?? "")
    }

    private var metrics: some View {
        let layout = dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 14))
            : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 12))
        return layout {
            cacheHitRate
            let messages = store.currentHistory.messageCount(for: store.selectedPeriod)
            MetricCell(title: "Messages", value: messages.map(MetricFormatter.tokens),
                       accessibleValue: messages.map(MetricFormatter.exactTokens))
            MetricCell(title: "Average speed", value: period.averageOutputTokensPerSecond.map {
                $0.formatted(.number.precision(.fractionLength(0...1))) + " tok/s"
            })
            .accessibilityHint("Average output speed for requests with reported timing in the selected period.")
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
