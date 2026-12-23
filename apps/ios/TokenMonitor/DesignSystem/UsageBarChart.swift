import Charts
import SwiftUI

/// Calendar bars with a scrubbing selection. Bars outside the shown period stay
/// visible but recede.
struct UsageBarChart: View {
    @Environment(\.locale) private var locale
    let bars: [UsageBar]
    let unit: Calendar.Component
    var metric = UsageMetric.tokens
    @Binding var selection: UsageBar?

    var body: some View {
        VStack(spacing: 6) {
            Chart(bars) { bar in
                BarMark(
                    x: .value("Date", bar.start, unit: unit),
                    y: .value(metric.label, bar.value(metric) ?? 0),
                    width: .ratio(0.66)
                )
                .foregroundStyle(DesignTokens.usage.opacity(opacity(of: bar)))
                .cornerRadius(3)
            }
            .chartXAxis(.hidden)
            .chartYAxis(.hidden)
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
