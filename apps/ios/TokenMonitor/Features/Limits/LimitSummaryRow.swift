import SwiftUI

/// One account on the Overview: a line per window, on columns every row shares.
/// The Limits page has the full card.
struct LimitSummaryRow: View {
    @Environment(AppPreferences.self) private var preferences
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.locale) private var locale
    @ScaledMetric(relativeTo: .subheadline) private var markSize = UsageRowMetrics.markSize
    @ScaledMetric(relativeTo: .caption) private var labelWidth = 62.0
    @ScaledMetric(relativeTo: .caption) private var valueWidth = 38.0
    @ScaledMetric(relativeTo: .caption) private var resetWidth = 44.0
    let provider: LimitProvider
    /// Several accounts of one provider need telling apart.
    let namesAccount: Bool
    let now: Date

    var body: some View {
        HStack(alignment: .top, spacing: UsageRowMetrics.markSpacing) {
            ProviderMark(provider: provider.provider, size: markSize)
            VStack(alignment: .leading, spacing: 8) {
                heading
                VStack(alignment: .leading, spacing: dynamicTypeSize.isAccessibilitySize ? 12 : 6) {
                    ForEach(provider.summaryWindows(limit: 4)) { line($0) }
                }
                if let staleness = provider.staleness(now: now, locale: locale) {
                    Text(verbatim: staleness).font(.caption2).foregroundStyle(.secondary)
                }
            }
        }
    }

    private var heading: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text(verbatim: ProviderPresentation.displayName(for: provider.provider)).font(DesignTokens.rowTitle).layoutPriority(1)
            if namesAccount {
                Text(verbatim: provider.accountTitle(maskingEmails: preferences.masksAccountEmails))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .truncationMode(.middle)
                    .privacySensitive()
            }
            Spacer(minLength: 8)
            LimitPlanLabel(provider: provider).font(.caption)
        }
        .lineLimit(1)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }

    private func line(_ window: LimitWindow) -> some View {
        let label = window.displayLabel(providerID: provider.provider)
        let percent = window.isCredits ? nil : provider.meterPercent(for: window)
        let reset = Date.hubTimestamp(from: window.resetsAt)
        let headline = provider.headline(for: window, locale: locale)
        return Group {
            if dynamicTypeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: 6) {
                    Text(verbatim: label).foregroundStyle(.secondary)
                    value(headline, window)
                    LimitMeter(provider: provider, window: window, now: now)
                }
            } else {
                HStack(spacing: 8) {
                    Text(verbatim: label)
                        .foregroundStyle(.secondary)
                        .minimumScaleFactor(0.75)
                        .frame(width: percent == nil ? nil : labelWidth, alignment: .leading)
                    if let percent {
                        LimitMeter(provider: provider, window: window, now: now, height: 5)
                        value(MetricFormatter.percent(percent), window).frame(width: valueWidth, alignment: .trailing)
                        Text(verbatim: reset.map { MetricFormatter.shortCountdown(to: $0, now: now, locale: locale) } ?? "")
                            .foregroundStyle(.secondary)
                            .minimumScaleFactor(0.75)
                            .frame(width: resetWidth, alignment: .trailing)
                    } else {
                        Spacer(minLength: 8)
                        value(headline, window)
                    }
                }
                .lineLimit(1)
            }
        }
        .font(.caption)
        .monospacedDigit()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: label))
        .accessibilityValue(Text(verbatim: [headline, reset.map { MetricFormatter.limitCountdown(to: $0, now: now, locale: locale) }]
            .compactMap { $0 }.joined(separator: ", ")))
    }

    private func value(_ text: String?, _ window: LimitWindow) -> some View {
        Text(verbatim: text ?? "—")
            .fontWeight(.semibold)
            .foregroundStyle(LimitMeter.tone(provider: provider, window: window))
            .contentTransition(.numericText())
    }
}
