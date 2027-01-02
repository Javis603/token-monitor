import SwiftUI

/// The selected period among the days around it. Scrubbing reads one bar.
struct TrendPreviewSection: View {
    @Environment(AppPreferences.self) private var preferences
    @Environment(TokenMonitorStore.self) private var store
    @Environment(\.locale) private var locale
    @ScaledMetric(relativeTo: .body) private var chartHeight = 120.0
    @State private var selectedBar: UsageBar?

    private var period: UsagePeriod { store.currentPeriod }

    var body: some View {
        let live = store.selectedPeriod == .allTime ? store.displayPeriod(.month) : store.displayPeriod(.today)
        let series = UsageBars.make(history: store.currentHistory, period: store.selectedPeriod, live: live)
        if !series.isEmpty {
            let composition = UsageComposition.make(bars: series.bars, metric: .tokens, period: period.clients)
            PageSection("Trend", route: .trend(.days30, .tokens)) {
                SurfaceCard {
                    VStack(alignment: .leading, spacing: 12) {
                HStack(alignment: .firstTextBaseline) {
                    if let selectedBar {
                        Text(UsageBarChart.label(for: selectedBar, unit: series.unit, locale: locale))
                        Spacer(minLength: 8)
                        Text(verbatim: reading(of: selectedBar)).foregroundStyle(.primary)
                    } else {
                        Text(series.title)
                        Spacer(minLength: 8)
                        if let average = series.bars.average(.tokens) {
                            Text(series.averageLabel(MetricFormatter.tokens(average)))
                        }
                    }
                }
                .font(.caption)
                .monospacedDigit()
                .foregroundStyle(.secondary)
                UsageBarChart(bars: series.bars, unit: series.unit, composition: composition, selection: $selectedBar)
                    .frame(height: chartHeight)
                if !composition.isEmpty {
                    UsageLegend(
                        composition: composition,
                        shares: selectedBar.map { composition.shares(of: $0, metric: .tokens) }
                            ?? periodShares(composition, bars: series.bars),
                        format: { share, _ in MetricFormatter.tokens(share.value) }
                    )
                }
                    }
                }
            }
            .onChange(of: store.selectedPeriod) { selectedBar = nil }
        }
    }

    /// The charted days stand in until a fixed range has loaded.
    private func periodShares(_ composition: UsageComposition, bars: [UsageBar]) -> [UsageComposition.Share] {
        if let clients = period.clients, period.totalTokens != nil {
            return composition.shares(of: clients, total: period.totalTokens)
        }
        return composition.shares(of: bars.filter(\.inPeriod), metric: .tokens)
    }

    private func reading(of bar: UsageBar) -> String {
        guard let tokens = bar.value(.tokens) else { return "—" }
        let cost = bar.value(.cost).map {
            " · " + MetricFormatter.historyCostFromUSD($0, unpricedTokens: bar.unpricedTokens, currency: preferences.currency)
        }
        return MetricFormatter.tokens(tokens) + (cost ?? "")
    }
}
