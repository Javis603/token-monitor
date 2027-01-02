import SwiftUI

/// Desktop's lifetime strip wraps into two rows on a phone.
struct LifetimeCard: View {
    @Environment(AppPreferences.self) private var preferences
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.locale) private var locale
    let summary: HistorySummary

    var body: some View {
        let count = dynamicTypeSize.isAccessibilitySize ? 1 : dynamicTypeSize > .xLarge ? 2 : 3
        SurfaceCard {
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 10), count: count),
                      alignment: .leading, spacing: 16) {
                if let tokens = summary.totalTokens {
                    reading("Total tokens", MetricFormatter.tokens(tokens), spoken: MetricFormatter.exactTokens(tokens))
                }
                if summary.totalCost != nil || (summary.unpricedTokens ?? 0) > 0 {
                    reading("Total cost", cost(), spoken: cost(spokenIn: locale))
                }
                if let time = summary.activeTimeMs {
                    reading("Active time", MetricFormatter.hoursAndMinutes(milliseconds: time))
                }
                if let messages = summary.messages {
                    reading("Messages", MetricFormatter.tokens(messages), spoken: MetricFormatter.exactTokens(messages))
                }
                if let peak = summary.peakDayTokens {
                    reading("Peak day", MetricFormatter.tokens(peak), spoken: MetricFormatter.exactTokens(peak))
                }
                if let model = summary.favoriteModel, !model.isEmpty {
                    reading("Favorite model", model)
                }
            }
        }
    }

    private func reading(_ label: LocalizedStringKey, _ value: String, spoken: String? = nil) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: value)
                .font(.headline.monospacedDigit())
                .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 2)
                .minimumScaleFactor(0.7)
            Text(label).font(.caption).foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(label))
        .accessibilityValue(spoken ?? value)
    }

    private func cost(spokenIn locale: Locale? = nil) -> String {
        let currency = preferences.currency
        if locale == nil, let usd = summary.totalCost, usd * currency.rateFromUSD >= 1_000 {
            let amount = currency.symbol + MetricFormatter.tokens(usd * currency.rateFromUSD)
            return (summary.unpricedTokens ?? 0) > 0 ? amount + " + ?" : amount
        }
        return MetricFormatter.historyCostFromUSD(summary.totalCost, unpricedTokens: summary.unpricedTokens,
                                                   currency: currency, spokenIn: locale)
    }
}
