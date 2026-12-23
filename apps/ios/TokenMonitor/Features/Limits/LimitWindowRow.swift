import SwiftUI

/// One quota window: its name, what is left, the meter and when it resets.
struct LimitWindowRow: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.locale) private var locale
    let provider: LimitProvider
    let window: LimitWindow
    let now: Date

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            VStack(alignment: .leading, spacing: 1) {
                Text(verbatim: window.displayLabel(providerID: provider.provider))
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                Text(reading)
                    .foregroundStyle(LimitMeter.tone(provider: provider, window: window))
                    .monospacedDigit()
                    .contentTransition(.numericText())
            }
            LimitMeter(provider: provider, window: window, now: now)
            detail
        }
        .accessibilityElement(children: .combine)
    }

    /// The number leads; words around it, such as "left", stay small.
    private var reading: AttributedString {
        let text = provider.headline(for: window, locale: locale) ?? "—"
        var reading = AttributedString(text)
        reading.font = .footnote.weight(.medium)
        let number = provider.remainingPercent(for: window).map(MetricFormatter.percent)
        let range = number.flatMap { reading.range(of: $0) } ?? reading.startIndex..<reading.endIndex
        reading[range].font = .title3.weight(.semibold)
        return reading
    }

    @ViewBuilder private var detail: some View {
        let reset = Date.hubTimestamp(from: window.resetsAt).map { date in
            Text("Reset \(MetricFormatter.limitCountdown(to: date, now: now, locale: locale))")
        } ?? nonEmpty(window.resetDescription).map { Text(verbatim: $0) }
        let money = provider.windowDetail(for: window)
        Group {
            if reset != nil || money != nil {
                let stacked = dynamicTypeSize.isAccessibilitySize
                let layout = stacked
                    ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
                    : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 8))
                layout {
                    reset
                    if !stacked { Spacer(minLength: 4) }
                    if let money { Text(verbatim: money) }
                }
                .monospacedDigit()
            }
            if let detail = nonEmpty(window.detail) { Text(verbatim: detail) }
        }
        .font(.caption)
        .foregroundStyle(.secondary)
    }

    private func nonEmpty(_ value: String?) -> String? {
        value.flatMap { $0.isEmpty ? nil : $0 }
    }
}
