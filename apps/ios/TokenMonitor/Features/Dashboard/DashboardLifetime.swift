import SwiftUI

/// These figures always describe the selected device's full history.
struct DashboardLifetime: View {
    let summary: HistorySummary?

    @Environment(AppPreferences.self) private var preferences
    @Environment(\.tokenUnits) private var tokenUnits
    @Environment(\.locale) private var locale
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @ScaledMetric(relativeTo: .subheadline) private var minimumWidth: CGFloat = 110
    @State private var width: CGFloat = 0

    var body: some View {
        SurfaceCard {
            let columns = dynamicTypeSize.isAccessibilitySize ? 1 :
                ([8, 4, 2].first { CGFloat($0) * minimumWidth + CGFloat($0 - 1) * 8 <= width } ?? 1)
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(minimum: 0), spacing: 8), count: columns),
                      alignment: .leading, spacing: 16) {
                metric("Total tokens", compact(summary?.totalTokens))
                metric("Total cost", summary?.totalCost.map { value in
                    let amount = value * preferences.currency.rateFromUSD
                    guard amount >= 1_000 else {
                        return MetricFormatter.historyCostFromUSD(value, unpricedTokens: summary?.unpricedTokens,
                                                                 currency: preferences.currency)
                    }
                    let formatted = preferences.currency.symbol + compact(amount)
                    return (summary?.unpricedTokens ?? 0) > 0 ? formatted + " + ?" : formatted
                })
                metric("Active days", summary?.lifetimeActiveDays.map(MetricFormatter.exactTokens))
                metric("Current streak", summary?.currentStreak.map(MetricFormatter.exactTokens))
                metric("Active time", summary?.activeTimeMs.map {
                    Duration.seconds(($0 / 1_000).rounded(.down)).formatted(.units(
                        allowed: [.hours, .minutes], width: .abbreviated).locale(locale))
                })
                metric("Peak day", compact(summary?.peakDayTokens))
                metric("Favorite model", summary?.favoriteModel)
                metric("Messages", compact(summary?.messages))
            }
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Lifetime")
    }

    private func compact(_ value: Double?) -> String {
        value.map { MetricFormatter.tokens($0, units: tokenUnits, locale: locale) } ?? "—"
    }

    private func metric(_ title: LocalizedStringKey, _ value: String?) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(verbatim: value.flatMap { $0.isEmpty ? nil : $0 } ?? "—")
                .font(.subheadline.bold().monospacedDigit())
                .fixedSize(horizontal: false, vertical: true)
            Text(title)
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(title))
        .accessibilityValue(Text(verbatim: value ?? "—"))
    }
}
