import SwiftUI

struct LimitWindowRow: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    let provider: LimitProvider
    let window: LimitWindow
    var stacksHeadline = false

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            if dynamicTypeSize.isAccessibilitySize || stacksHeadline {
                VStack(alignment: .leading, spacing: 4) {
                    title
                    value
                }
            } else {
                HStack(alignment: .firstTextBaseline, spacing: 4) {
                    title.fixedSize(horizontal: true, vertical: false)
                    Spacer(minLength: 4)
                    value.fixedSize(horizontal: true, vertical: false)
                }
            }

            if window.showMeter != false, let remainingPercent {
                UsageMeter(value: remainingPercent, maximum: 100, color: ProviderPresentation.color(for: provider.provider), height: 5)
            }

            if Date.hubTimestamp(from: window.resetsAt) != nil
                || nonEmpty(window.resetDescription) != nil
                || monetaryDetail != nil {
                let detailLayout = dynamicTypeSize.isAccessibilitySize
                    ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
                    : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 8))
                detailLayout {
                    if let resetDate = Date.hubTimestamp(from: window.resetsAt) {
                        HStack(spacing: 4) {
                            Text(verbatim: "Reset")
                            TimelineView(.periodic(from: .now, by: 60)) { context in
                                Text(MetricFormatter.limitCountdown(to: resetDate, now: context.date, locale: MetricFormatter.desktopQuotaLocale))
                                    .monospacedDigit()
                            }
                        }
                    } else if let description = nonEmpty(window.resetDescription) {
                        Text(description)
                    }
                    if let monetaryDetail {
                        if !dynamicTypeSize.isAccessibilitySize {
                            Spacer(minLength: 4)
                        }
                        Text(verbatim: monetaryDetail)
                            .monospacedDigit()
                    }
                }
                .font(dynamicTypeSize.isAccessibilitySize ? .footnote : .caption)
                .foregroundStyle(.secondary)
            }

            if let detail = nonEmpty(window.detail) {
                Text(detail)
                    .font(dynamicTypeSize.isAccessibilitySize ? .footnote : .caption)
                    .foregroundStyle(.secondary)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private var windowTitle: String {
        window.displayLabel(providerID: provider.provider)
    }

    private var remainingPercent: Double? {
        provider.remainingPercent(for: window)
    }

    private var headline: String? {
        if (provider.normalizedProviderID == "commandcode" || provider.normalizedProviderID == "zed"),
           window.kind == "billing", window.showMeter != false,
           let remainingPercent {
            return MetricFormatter.remaining(remainingPercent, locale: MetricFormatter.desktopQuotaLocale)
        }
        if window.isCredits {
            guard let amount = window.remaining ?? provider.balance?.amount else {
                return nil
            }
            return MetricFormatter.currency(amount, code: sourceCurrency)
        }
        if window.metric == "spend", let used = window.used {
            return MetricFormatter.currency(used, code: sourceCurrency)
        }
        if let remainingPercent {
            return MetricFormatter.remaining(remainingPercent, locale: MetricFormatter.desktopQuotaLocale)
        }
        if let remaining = window.remaining {
            return remaining.formatted(.number.precision(.fractionLength(0...2)))
        }
        if let used = window.used {
            return used.formatted(.number.precision(.fractionLength(0...2)))
        }
        return nil
    }

    private var sourceCurrency: String {
        window.currency ?? provider.balance?.currency ?? "USD"
    }

    private var monetaryDetail: String? {
        provider.windowDetail(for: window)
    }

    private var title: some View {
        Text(verbatim: windowTitle)
            .font(dynamicTypeSize.isAccessibilitySize ? .body : .footnote)
            .foregroundStyle(.secondary)
    }

    private var value: some View {
        Text(headline ?? "—")
            .font(dynamicTypeSize.isAccessibilitySize ? .body.weight(.semibold) : .footnote.weight(.semibold))
            .monospacedDigit()
            .foregroundStyle(valueTone)
            .contentTransition(.numericText())
    }

    /// A quota that is running out says so; red is kept for one that has.
    private var valueTone: Color {
        guard window.showMeter != false, !window.isCredits, let remainingPercent else { return .primary }
        return remainingPercent <= 0 ? DesignTokens.critical : remainingPercent <= 15 ? DesignTokens.warning : .primary
    }

    private func nonEmpty(_ value: String?) -> String? {
        guard let value, !value.isEmpty else {
            return nil
        }
        return value
    }
}
