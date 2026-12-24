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
                    LimitAccountBlock(provider: first) {
                        name(of: first)
                    } note: {
                        if let label = first.presentationLabel { Text(verbatim: label).font(.footnote.weight(.semibold)) }
                    }
                } else {
                    HeadingRow { name(of: first) } trailing: {
                        Text(MetricFormatter.accountCount(providers.count, locale: locale))
                            .font(.footnote).foregroundStyle(.secondary)
                    }
                    if preferences.workbuddyQuotaTotalEnabled, let total = WorkBuddyQuotaTotal.window(for: providers) {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("Combined quota").font(.footnote.weight(.semibold))
                            LimitWindowRow(provider: first, window: total, now: .now)
                        }
                        Divider()
                    }
                    ForEach(providers) { provider in
                        LimitAccountBlock(provider: provider) {
                            Text(provider.accountTitle(maskingEmails: preferences.masksAccountEmails))
                                .font(.footnote.weight(.semibold))
                                .lineLimit(2)
                                .privacySensitive()
                        } note: {
                            EmptyView()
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

/// One account: who it is, its plan and freshness, then its windows and balances.
private struct LimitAccountBlock<Name: View, Note: View>: View {
    let provider: LimitProvider
    @ViewBuilder let name: Name
    @ViewBuilder let note: Note

    var body: some View {
        TimelineView(.periodic(from: .now, by: 60)) { timeline in
            VStack(alignment: .leading, spacing: 12) {
                VStack(alignment: .leading, spacing: 3) {
                    HeadingRow { name } trailing: { LimitPlanLabel(provider: provider).font(.footnote) }
                    note
                    if let freshness = provider.freshness(now: timeline.date) {
                        Text(verbatim: freshness).font(.caption).foregroundStyle(.secondary)
                    }
                }
                if provider.displayWindows.isEmpty {
                    Text("No quota windows available").font(.footnote).foregroundStyle(.secondary)
                } else {
                    LimitWindowGrid(provider: provider, windows: provider.displayWindows, now: timeline.date)
                }
                ProviderSpendRow(provider: provider)
                if let credits = provider.resetCredits { ResetCreditsRow(credits: credits, now: timeline.date) }
            }
        }
    }
}
