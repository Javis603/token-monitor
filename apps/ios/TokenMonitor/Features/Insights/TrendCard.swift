import SwiftUI

struct TrendSection: View {
    let history: UsageHistory
    @State private var range = TrendRange.days30
    @State private var metric = UsageMetric.tokens

    var body: some View {
        PageSection {
            SectionHeader(title: "Trend", route: .trend(range, metric)) {
                if history.monthly?.isEmpty == false { Text("Monthly history") }
            }
        } content: {
            TrendCard(history: history, range: $range, metric: $metric)
        }
    }
}

struct TrendDetailView: View {
    @State var range: TrendRange
    @State var metric: UsageMetric
    @Environment(TokenMonitorStore.self) private var store

    var body: some View {
        let history = store.currentHistory
        CardPage {
            ConnectionStatusNotice(phase: store.connectionNoticePhase) { Task { await store.refresh() } }
            TrendCard(history: history, range: $range, metric: $metric)
            MonthlyHistorySection(months: history.monthly ?? [])
        }
        .refreshable { await store.refresh() }
        .navigationTitle("Trend")
        .navigationBarTitleDisplayMode(.inline)
    }
}

struct UsageMetricPicker: View {
    @Binding var metric: UsageMetric

    var body: some View {
        Picker("Metric", selection: $metric) {
            ForEach(UsageMetric.allCases) { Text($0.label).tag($0) }
        }
        .pickerStyle(.segmented)
        .labelsHidden()
        .fixedSize()
        .sensoryFeedback(.selection, trigger: metric)
    }
}

private struct TrendCard: View {
    let history: UsageHistory
    @Binding var range: TrendRange
    @Binding var metric: UsageMetric

    var body: some View {
        let bars = range.bars(in: history)
        SurfaceCard {
            VStack(alignment: .leading, spacing: 14) {
                Picker("Range", selection: $range) {
                    ForEach(TrendRange.allCases) { Text($0.label).tag($0) }
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .sensoryFeedback(.selection, trigger: range)

                TrendPlot(bars: bars, composition: .make(bars: bars, metric: metric), range: range, metric: $metric)
                    .id(range)
                if !bars.isEmpty {
                    Divider()
                    NavigationLink(value: AppRoute.dailyBreakdown(range, metric)) {
                        HStack {
                            Label("Daily breakdown", systemImage: "calendar")
                            Spacer()
                        }
                        .font(DesignTokens.rowTitle)
                        .frame(minHeight: DesignTokens.controlHeight)
                        .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .navigationLinkIndicatorVisibility(.visible)
                    .padding(.vertical, -8)
                }
            }
        }
    }
}

/// Scrubbing updates the readout and legend without rebuilding the calendar buckets.
private struct TrendPlot: View {
    @Environment(AppPreferences.self) private var preferences
    @Environment(\.locale) private var locale
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @ScaledMetric(relativeTo: .body) private var chartHeight = 150.0
    let bars: [UsageBar]
    let composition: UsageComposition
    let range: TrendRange
    @Binding var metric: UsageMetric
    @State private var selection: UsageBar?

    var body: some View {
        let hasData = bars.contains { $0.value(metric) != nil }
        let layout = dynamicTypeSize > .xLarge
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 10))
            : AnyLayout(HStackLayout(spacing: 8))
        layout {
            if hasData {
                headline
            } else {
                Label("No Usage Yet", systemImage: "chart.bar")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
            if dynamicTypeSize <= .xLarge { Spacer(minLength: 0) }
            UsageMetricPicker(metric: $metric)
        }
        if hasData {
            UsageBarChart(bars: bars, unit: range.unit, metric: metric, composition: composition, selection: $selection)
                .frame(height: chartHeight)
                .onChange(of: metric) { selection = nil }
            if !composition.isEmpty {
                UsageLegend(composition: composition, shares: selection.map { composition.shares(of: $0, metric: metric) }
                                ?? composition.shares(of: bars, metric: metric)) { share, locale in
                    reading(share.value, unpriced: share.unpricedTokens, spokenIn: locale)
                }
            }
        }
    }

    private var headline: some View {
        VStack(alignment: .leading, spacing: 2) {
            Group {
                if let selection {
                    Text(verbatim: UsageBarChart.label(for: selection, unit: range.unit, locale: locale))
                } else {
                    Text(range.totalCaption)
                }
            }
            .font(.caption)
            .foregroundStyle(.secondary)
            Text(verbatim: selection.map { reading($0.value(metric), unpriced: $0.unpricedTokens) }
                 ?? reading(bars.compactMap { $0.value(metric) }.reduce(0, +), unpriced: unpriced(bars)))
                .font(.title2.weight(.semibold))
                .lineLimit(1)
                .minimumScaleFactor(0.65)
                .contentTransition(.numericText())
            if let average = bars.average(metric) {
                Text(range.averageLabel(reading(average, unpriced: unpriced(bars.filter { !$0.isOpen }))))
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .monospacedDigit()
    }

    private func unpriced(_ bars: [UsageBar]) -> Double { bars.compactMap(\.unpricedTokens).reduce(0, +) }

    private func reading(_ value: Double?, unpriced: Double?, spokenIn locale: Locale? = nil) -> String {
        guard let value else { return "—" }
        return metric == .tokens
            ? MetricFormatter.tokens(value)
            : MetricFormatter.historyCostFromUSD(value, unpricedTokens: unpriced, currency: preferences.currency, spokenIn: locale)
    }
}
