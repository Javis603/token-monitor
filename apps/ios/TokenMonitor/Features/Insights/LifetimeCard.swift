import SwiftUI

/// All-time totals: what was used, then how it was used.
struct LifetimeCard: View {
    @Environment(AppPreferences.self) private var preferences
    @Environment(\.locale) private var locale
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let summary: HistorySummary?

    private var stacked: Bool { dynamicTypeSize.isAccessibilitySize }

    var body: some View {
        SurfaceCard {
            VStack(alignment: .leading, spacing: 16) {
                let layout = stacked
                    ? AnyLayout(VStackLayout(alignment: .leading, spacing: 14))
                    : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 16))
                layout {
                    headline("Total tokens", value: summary?.totalTokens.map(MetricFormatter.tokens))
                    headline("Total cost", value: summary?.totalCost.map {
                        MetricFormatter.historyCostFromUSD($0, unpricedTokens: summary?.unpricedTokens, currency: preferences.currency)
                    })
                }
                Divider()
                LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 12), count: stacked ? 1 : 3), alignment: .leading, spacing: 16) {
                    MetricCell(title: "Active days", value: summary?.lifetimeActiveDays.map(MetricFormatter.exactTokens))
                    MetricCell(title: "Current streak", value: summary?.currentStreak.map { MetricFormatter.days($0, locale: locale) })
                    MetricCell(title: "Longest streak", value: summary?.longestStreak.map { MetricFormatter.days($0, locale: locale) })
                    MetricCell(title: "Active time", value: summary?.activeTimeMs.map { MetricFormatter.duration(milliseconds: $0, locale: locale) })
                    MetricCell(title: "Messages", value: summary?.messages.map(MetricFormatter.tokens),
                               accessibleValue: summary?.messages.map(MetricFormatter.exactTokens))
                    MetricCell(title: "Peak day", value: summary?.peakDayTokens.map(MetricFormatter.tokens))
                }
                if let model = summary?.favoriteModel, !model.isEmpty {
                    Divider()
                    LabeledContent {
                        HStack(spacing: 6) {
                            ProviderMark(provider: ProviderPresentation.modelVendor(for: model), size: 16)
                            Text(model).lineLimit(1).minimumScaleFactor(0.7)
                        }
                        .font(DesignTokens.rowTitle)
                        .foregroundStyle(.primary)
                    } label: {
                        Text("Favorite model").font(.caption).foregroundStyle(.secondary)
                    }
                    .accessibilityElement(children: .combine)
                }
            }
        }
    }

    private func headline(_ title: LocalizedStringKey, value: String?) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(title).font(.caption).foregroundStyle(.secondary)
            Text(value ?? "—")
                .font(.title.weight(.semibold))
                .monospacedDigit()
                .lineLimit(1)
                .minimumScaleFactor(0.6)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}
