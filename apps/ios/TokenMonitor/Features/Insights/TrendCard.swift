import SwiftUI

struct TrendDetailView: View {
    @Environment(TokenMonitorStore.self) private var store

    var body: some View {
        let history = store.currentHistory
        CardPage {
            ConnectionStatusNotice(phase: store.connectionNoticePhase) { Task { await store.refresh() } }
            TrendCard(history: history)
            PageSection("Monthly history") { MonthlyHistoryCard(months: history.monthly ?? []) }
        }
        .refreshable { await store.refresh() }
        .navigationTitle("Trend")
        .navigationBarTitleDisplayMode(.inline)
    }
}

/// Usage over a chosen range. The headline follows the finger while scrubbing
/// and returns to the range's total when it lifts.
struct TrendCard: View {
    @Environment(AppPreferences.self) private var preferences
    @Environment(\.locale) private var locale
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @ScaledMetric(relativeTo: .body) private var chartHeight = 150.0
    let history: UsageHistory
    @State private var metric = UsageMetric.tokens
    @State private var range = TrendRange.days30
    @State private var selection: UsageBar?

    var body: some View {
        let bars = range.bars(in: history)
        let composition = UsageComposition.make(bars: bars, metric: metric)
        SurfaceCard {
            VStack(alignment: .leading, spacing: 16) {
                pickers
                if bars.contains(where: { $0.value(metric) != nil }) {
                    headline(bars)
                    UsageBarChart(bars: bars, unit: range.unit, metric: metric, composition: composition, selection: $selection)
                        .frame(height: chartHeight)
                    if !composition.isEmpty {
                        UsageLegend(composition: composition, shares: selection.map { composition.shares(of: $0, metric: metric) }
                                        ?? composition.shares(of: bars, metric: metric)) { reading($0, unpriced: nil) }
                    }
                } else {
                    Label("No Usage Yet", systemImage: "chart.bar")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
            }
        }
        .onChange(of: range) { selection = nil }
    }

    private var pickers: some View {
        let layout = dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 10))
            : AnyLayout(HStackLayout(spacing: 12))
        return layout {
            Picker("Metric", selection: $metric) {
                ForEach(UsageMetric.allCases) { Text($0.label).tag($0) }
            }
            Picker("Range", selection: $range) {
                ForEach(TrendRange.allCases) { Text($0.shortLabel).accessibilityLabel(Text($0.label)).tag($0) }
            }
        }
        .pickerStyle(.segmented)
        .labelsHidden()
        .sensoryFeedback(.selection, trigger: metric)
        .sensoryFeedback(.selection, trigger: range)
    }

    private func headline(_ bars: [UsageBar]) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: selection.map { reading($0.value(metric), unpriced: $0.unpricedTokens) } ?? reading(total(bars), unpriced: unpriced(bars)))
                    .font(.title2.weight(.semibold))
                    .contentTransition(.numericText())
                Group {
                    if let selection {
                        Text(verbatim: UsageBarChart.label(for: selection, unit: range.unit, locale: locale))
                    } else {
                        Text(range.totalCaption)
                    }
                }
                .font(.caption)
                .foregroundStyle(.secondary)
            }
            Spacer(minLength: 8)
            if let average = bars.average(metric) {
                let completed = bars.filter { !$0.isOpen }
                Text(range.averageLabel(reading(average, unpriced: unpriced(completed))))
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .monospacedDigit()
    }

    private func total(_ bars: [UsageBar]) -> Double { bars.compactMap { $0.value(metric) }.reduce(0, +) }
    private func unpriced(_ bars: [UsageBar]) -> Double { bars.compactMap(\.unpricedTokens).reduce(0, +) }

    private func reading(_ value: Double?, unpriced: Double?) -> String {
        guard let value else { return "—" }
        return metric == .tokens
            ? MetricFormatter.tokens(value)
            : MetricFormatter.historyCostFromUSD(value, unpricedTokens: unpriced, currency: preferences.currency)
    }
}
