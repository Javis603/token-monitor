import SwiftUI

/// One account in Overview. Keep percentages aligned across accounts and
/// delegate monetary readings and large text to the full Limits layout.
struct LimitSummaryRow: View {
    @Environment(AppPreferences.self) private var preferences
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @ScaledMetric(relativeTo: .subheadline) private var markSize = 18.0
    @ScaledMetric(relativeTo: .caption) private var labelWidth = 58.0
    @ScaledMetric(relativeTo: .caption) private var resetWidth = 48.0
    @ScaledMetric(relativeTo: .caption) private var valueWidth = 38.0
    let provider: LimitProvider
    let namesAccount: Bool
    let now: Date

    var body: some View {
        let brand = ProviderPresentation.displayName(for: provider.provider)
        let name = namesAccount ? provider.accountTitle(maskingEmails: preferences.masksAccountEmails) : brand
        VStack(alignment: .leading, spacing: 8) {
            let heading = dynamicTypeSize.isAccessibilitySize
                ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
                : AnyLayout(HStackLayout(spacing: 8))
            heading {
                HStack(spacing: 8) {
                    ProviderMark(provider: provider.provider, size: markSize)
                    Text(verbatim: name)
                        .font(DesignTokens.rowTitle)
                        .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
                        .truncationMode(.middle)
                        .privacySensitive(namesAccount)
                        .accessibilityLabel(Text(verbatim: name == brand ? brand : "\(brand), \(name)"))
                }
                if !dynamicTypeSize.isAccessibilitySize { Spacer(minLength: 0) }
                LimitPlanLabel(provider: provider).font(.caption)
            }
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
            VStack(alignment: .leading, spacing: 8) {
                if !namesAccount, let label = provider.presentationLabel {
                    Text(verbatim: label).font(.footnote).privacySensitive()
                }
                ForEach(LimitWindowSection.make(provider: provider, windows: provider.displayWindows)) { section in
                    if let title = section.title { Text(verbatim: title).font(.caption.weight(.medium)) }
                    ForEach(section.rows.flatMap { $0 }) { window in
                        reading(window)
                    }
                }
                if provider.displayWindows.isEmpty {
                    ProviderSpendRow(provider: provider)
                    if provider.isHealthy, provider.balance?.spendEntries.isEmpty != false {
                        Text("No quota windows available").font(.caption).foregroundStyle(.secondary)
                    }
                }
                if provider.stale == true, let freshness = provider.freshness(now: now) {
                    Text(verbatim: freshness).font(.caption).foregroundStyle(.secondary)
                }
            }
            .padding(.leading, dynamicTypeSize.isAccessibilitySize ? 0 : markSize + 8)
        }
    }

    @ViewBuilder private func reading(_ window: LimitWindow) -> some View {
        if !dynamicTypeSize.isAccessibilitySize, !window.isCredits, window.metric != "spend",
           let percent = provider.meterPercent(for: window) {
            let label = window.displayLabel(providerID: provider.provider)
            let reset = Date.hubTimestamp(from: window.resetsAt).map { MetricFormatter.limitCountdown(to: $0, now: now) }
                ?? window.resetDescription
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) {
                    Text(verbatim: label).frame(minWidth: labelWidth, alignment: .leading)
                    Text(verbatim: reset ?? "").frame(minWidth: resetWidth, alignment: .trailing)
                    LimitMeter(provider: provider, window: window, height: 5).frame(minWidth: 52)
                    Text(verbatim: MetricFormatter.percent(percent))
                        .fontWeight(.semibold)
                        .foregroundStyle(LimitMeter.tone(provider: provider, window: window))
                        .frame(minWidth: valueWidth, alignment: .trailing)
                }
                .font(.caption)
                .foregroundStyle(.secondary)
                .monospacedDigit()
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(Text(verbatim: label))
                .accessibilityValue(Text(verbatim: [MetricFormatter.remaining(percent), reset.map { "Reset \($0)" }].compactMap { $0 }.joined(separator: ", ")))
                LimitWindowRow(provider: provider, window: window, now: now)
            }
        } else {
            LimitWindowRow(provider: provider, window: window, now: now)
        }
    }
}
