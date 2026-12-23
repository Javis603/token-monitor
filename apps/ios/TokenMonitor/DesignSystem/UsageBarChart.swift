import Charts
import SwiftUI

/// Calendar bars stacked by tool, with the average across them and a scrubbing
/// selection. Bars outside the shown period stay visible but recede.
struct UsageBarChart: View {
    @Environment(\.locale) private var locale
    let bars: [UsageBar]
    let unit: Calendar.Component
    var metric = UsageMetric.tokens
    /// Empty when the Hub sent no split by tool; bars are then one color.
    let composition: UsageComposition
    @Binding var selection: UsageBar?

    var body: some View {
        VStack(spacing: 6) {
            Chart {
                ForEach(bars) { bar in
                    ForEach(shares(of: bar)) { share in
                        BarMark(
                            x: .value("Date", bar.start, unit: unit),
                            y: .value(metric.label, share.value),
                            width: .ratio(0.66)
                        )
                        .foregroundStyle(color(of: share).opacity(opacity(of: bar)))
                        .cornerRadius(composition.isEmpty ? 3 : 1.5)
                        .accessibilityLabel(Text(verbatim: spokenLabel(share, of: bar)))
                    }
                }
                if let average = bars.average(metric) {
                    RuleMark(y: .value("Average", average))
                        .foregroundStyle(Color.secondary.opacity(0.7))
                        .lineStyle(StrokeStyle(lineWidth: 1, dash: [3, 3]))
                        .accessibilityHidden(true)
                }
            }
            .chartXAxis(.hidden)
            .chartYAxis(.hidden)
            .chartLegend(.hidden)
            .chartXScale(domain: domain)
            .chartYScale(domain: 0...max(1, bars.compactMap { $0.value(metric) }.max() ?? 1))
            .chartXSelection(value: scrubbedDate)
            .accessibilityLabel(Text(metric.label))
            HStack {
                if let first = bars.first { Text(label(for: first)) }
                Spacer()
                if let last = bars.last { Text(label(for: last)) }
            }
            .font(.caption2)
            .foregroundStyle(.secondary)
            .accessibilityHidden(true)
        }
        .sensoryFeedback(.selection, trigger: selection?.id) { _, new in new != nil }
    }

    func label(for bar: UsageBar) -> String { UsageBarChart.label(for: bar, unit: unit, locale: locale) }

    static func label(for bar: UsageBar, unit: Calendar.Component, locale: Locale) -> String {
        let format: Date.FormatStyle = unit == .month ? .dateTime.year().month(.abbreviated) : .dateTime.month(.abbreviated).day()
        return bar.start.formatted(format.locale(locale))
    }

    /// Fixed to the calendar, so missing days at either end keep their place.
    private var domain: ClosedRange<Date> {
        let start = bars.first?.start ?? .now
        let last = bars.last?.start ?? start
        return start...(Calendar.autoupdatingCurrent.date(byAdding: unit, value: 1, to: last) ?? last)
    }

    private func shares(of bar: UsageBar) -> [UsageComposition.Share] {
        composition.shares(of: bar, metric: metric)
    }

    private func color(of share: UsageComposition.Share) -> Color {
        composition.isEmpty ? DesignTokens.usage : composition.color(for: share.client)
    }

    private func spokenLabel(_ share: UsageComposition.Share, of bar: UsageBar) -> String {
        [label(for: bar), share.client.map(ClientPresentation.displayName)].compactMap { $0 }.joined(separator: ", ")
    }

    private func opacity(of bar: UsageBar) -> Double {
        if let selection { return selection.id == bar.id ? 1 : 0.35 }
        return bar.inPeriod ? 1 : 0.35
    }

    /// Reports nil once the finger lifts, so the reading returns to the period.
    private var scrubbedDate: Binding<Date?> {
        Binding {
            selection?.start
        } set: { date in
            selection = date.flatMap { date in bars.last { $0.start <= date } ?? bars.first }
        }
    }
}
