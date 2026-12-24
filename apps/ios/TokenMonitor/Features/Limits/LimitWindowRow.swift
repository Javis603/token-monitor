import SwiftUI

/// One quota window as desktop draws it: name and what is left on one line,
/// the meter, then when it resets.
struct LimitWindowRow: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let provider: LimitProvider
    let window: LimitWindow
    let now: Date

    private var stacked: Bool { dynamicTypeSize.isAccessibilitySize }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            // A long value drops under its name rather than shrinking.
            if stacked {
                VStack(alignment: .leading, spacing: 4) { label; reading }
            } else {
                ViewThatFits(in: .horizontal) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) { label; Spacer(minLength: 0); reading }
                    VStack(alignment: .leading, spacing: 2) { label; reading }
                }
            }
            LimitMeter(provider: provider, window: window)
            detail
        }
        .accessibilityElement(children: .combine)
    }

    private var label: some View {
        Text(verbatim: window.displayLabel(providerID: provider.provider))
            .font(.footnote)
            .foregroundStyle(.secondary)
            .lineLimit(stacked ? nil : 1)
    }

    private var reading: some View {
        Text(verbatim: provider.headline(for: window) ?? "—")
            .font(.footnote.weight(.semibold))
            .foregroundStyle(LimitMeter.tone(provider: provider, window: window))
            .monospacedDigit()
            .lineLimit(1)
            .contentTransition(.numericText())
    }

    @ViewBuilder private var detail: some View {
        let reset = Date.hubTimestamp(from: window.resetsAt).map { "Reset \(MetricFormatter.limitCountdown(to: $0, now: now))" }
            ?? nonEmpty(window.resetDescription)
        let money = provider.windowDetail(for: window)
        Group {
            if reset != nil || money != nil {
                let layout = stacked
                    ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
                    : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 8))
                layout {
                    if let reset { Text(verbatim: reset) }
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
