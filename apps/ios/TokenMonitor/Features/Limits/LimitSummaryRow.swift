import SwiftUI

/// One account on the Overview, in the shape of the desktop dashboard's Limits
/// panel: a line per window, on columns every row shares.
struct LimitSummaryRow: View {
    @Environment(AppPreferences.self) private var preferences
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @ScaledMetric(relativeTo: .subheadline) private var markSize = UsageRowMetrics.markSize
    @ScaledMetric(relativeTo: .caption) private var labelWidth = 58.0
    @ScaledMetric(relativeTo: .caption) private var resetWidth = 46.0
    @ScaledMetric(relativeTo: .caption) private var valueWidth = 38.0
    let provider: LimitProvider
    /// Several accounts of one provider go by their account; the mark names the provider.
    let namesAccount: Bool
    let now: Date

    private var stacked: Bool { dynamicTypeSize.isAccessibilitySize }

    var body: some View {
        HStack(alignment: .top, spacing: UsageRowMetrics.markSpacing) {
            ProviderMark(provider: provider.provider, size: markSize)
            VStack(alignment: .leading, spacing: 9) {
                heading
                VStack(alignment: .leading, spacing: stacked ? 12 : 8) {
                    ForEach(provider.summaryWindows(limit: 4)) { line($0) }
                }
                if provider.stale == true, let freshness = provider.freshness(now: now) {
                    Text(verbatim: freshness).font(.caption2).foregroundStyle(.secondary)
                }
            }
        }
    }

    private var heading: some View {
        let name = ProviderPresentation.displayName(for: provider.provider)
        return HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(verbatim: namesAccount ? provider.accountTitle(maskingEmails: preferences.masksAccountEmails) : name)
                .font(DesignTokens.rowTitle)
                .truncationMode(.middle)
                .privacySensitive(namesAccount)
            Spacer(minLength: 8)
            LimitPlanLabel(provider: provider).font(.caption)
        }
        .lineLimit(1)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Text(verbatim: namesAccount ? "\(name), \(provider.accountTitle(maskingEmails: preferences.masksAccountEmails))" : name))
        .accessibilityAddTraits(.isHeader)
    }

    private func line(_ window: LimitWindow) -> some View {
        let label = window.displayLabel(providerID: provider.provider)
        let percent = window.isCredits ? nil : provider.meterPercent(for: window)
        let countdown = Date.hubTimestamp(from: window.resetsAt).map { MetricFormatter.limitCountdown(to: $0, now: now) }
        let headline = provider.headline(for: window)
        return Group {
            if stacked {
                VStack(alignment: .leading, spacing: 6) {
                    Text(verbatim: label).foregroundStyle(.secondary)
                    value(headline, window)
                    LimitMeter(provider: provider, window: window)
                }
            } else {
                HStack(spacing: 8) {
                    Text(verbatim: label)
                        .foregroundStyle(.secondary)
                        .frame(width: percent == nil ? nil : labelWidth, alignment: .leading)
                    if let percent {
                        Text(verbatim: countdown ?? "")
                            .foregroundStyle(.secondary)
                            .frame(width: resetWidth, alignment: .trailing)
                        LimitMeter(provider: provider, window: window, height: 5)
                        value(MetricFormatter.percent(percent), window).frame(width: valueWidth, alignment: .trailing)
                    } else {
                        Spacer(minLength: 8)
                        value(headline, window)
                    }
                }
                .lineLimit(1)
                .minimumScaleFactor(0.75)
            }
        }
        .font(.caption)
        .monospacedDigit()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: label))
        .accessibilityValue(Text(verbatim: [headline, countdown.map { "Reset \($0)" }].compactMap { $0 }.joined(separator: ", ")))
    }

    private func value(_ text: String?, _ window: LimitWindow) -> some View {
        Text(verbatim: text ?? "—")
            .fontWeight(.semibold)
            .foregroundStyle(LimitMeter.tone(provider: provider, window: window))
            .contentTransition(.numericText())
    }
}
