import SwiftUI

/// One provider's quotas. A single account reads straight from the provider
/// heading; several get their own divided block under it.
struct ProviderLimitCard: View {
    @Environment(AppPreferences.self) private var preferences
    @Environment(\.locale) private var locale
    @ScaledMetric(relativeTo: .headline) private var markSize = UsageRowMetrics.markSize
    let providers: [LimitProvider]

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if let first = providers.first {
                if providers.count == 1 {
                    HeadingRow { name(of: first) } trailing: { LimitPlanLabel(provider: first) }
                    LimitAccountBody(provider: first, title: first.presentationLabel)
                } else {
                    HeadingRow { name(of: first) } trailing: {
                        Text(MetricFormatter.accountCount(providers.count, locale: locale))
                            .font(.footnote).foregroundStyle(.secondary)
                    }
                    if preferences.workbuddyQuotaTotalEnabled, let total = WorkBuddyQuotaTotal.window(for: providers) {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("Combined quota").font(.footnote.weight(.semibold))
                            LimitWindowRow(provider: first, window: total)
                        }
                        Divider()
                    }
                    ForEach(providers) { provider in
                        VStack(alignment: .leading, spacing: 12) {
                            HeadingRow {
                                Text(provider.accountTitle(maskingEmails: preferences.masksAccountEmails))
                                    .font(.footnote.weight(.semibold))
                                    .lineLimit(2)
                                    .privacySensitive()
                            } trailing: {
                                LimitPlanLabel(provider: provider)
                            }
                            LimitAccountBody(provider: provider, title: nil)
                        }
                        if provider.id != providers.last?.id { Divider() }
                    }
                }
            }
        }
    }

    private func name(of provider: LimitProvider) -> some View {
        HStack(spacing: 8) {
            ProviderMark(provider: provider.provider, size: markSize)
            Text(ProviderPresentation.displayName(for: provider.provider)).font(.headline)
        }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

/// Leading and trailing text on one baseline, stacked at accessibility sizes.
private struct HeadingRow<Leading: View, Trailing: View>: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @ViewBuilder let leading: Leading
    @ViewBuilder let trailing: Trailing

    var body: some View {
        let layout = dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
            : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 12))
        layout {
            leading
            if !dynamicTypeSize.isAccessibilitySize { Spacer(minLength: 0) }
            trailing
        }
    }
}

private struct LimitPlanLabel: View {
    let provider: LimitProvider

    var body: some View {
        Group {
            switch provider.planCell {
            case let .plan(plan): Text(plan)
            case let .status(key): Text(LocalizedStringKey(key))
            case nil: EmptyView()
            }
        }
        .font(.footnote)
        .foregroundStyle(.secondary)
    }
}

/// An account's windows and the balances that go with them.
private struct LimitAccountBody: View {
    let provider: LimitProvider
    let title: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let title { Text(verbatim: title).font(.footnote.weight(.semibold)) }
            if provider.displayWindows.isEmpty {
                Text("No quota windows available").font(.footnote).foregroundStyle(.secondary)
            } else {
                LimitWindowGrid(provider: provider, windows: provider.displayWindows)
            }
            ProviderSpendRow(provider: provider)
            if let credits = provider.resetCredits { ResetCreditsRow(credits: credits) }
            if provider.showsFreshnessLine, let text = provider.freshnessText(locale: MetricFormatter.desktopQuotaLocale) {
                Text(verbatim: text).font(.caption2).foregroundStyle(.tertiary)
            }
        }
    }
}

extension LimitProvider {
    /// Freshness line under a provider name: "Updated …", or "Stale · …" once
    /// the report is stale; nil when the Hub sent no timestamp.
    func freshnessText(locale: Locale) -> String? {
        let isStale = stale == true
        if let date = Date.hubTimestamp(from: updatedAt) {
            return date.limitFreshnessDescription(stale: isStale, locale: locale)
        }
        return isStale ? Date.staleWord(for: locale) : nil
    }
}
