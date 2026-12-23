import SwiftUI

struct MonthlyHistoryCard: View {
    @Environment(AppPreferences.self) private var preferences
    @Environment(\.locale) private var locale
    let months: [HistoryMonth]

    var body: some View {
        let visible = Array(months.sorted { ($0.month ?? "") > ($1.month ?? "") }.prefix(12))
        if visible.isEmpty {
            CardPlaceholder(title: "No Usage Yet", systemImage: "calendar")
        } else {
            let maximum = UsageRowPresentation.maximum(visible.map(\.tokens))
            SurfaceCard(padding: 0) {
                VStack(spacing: 0) {
                    ForEach(visible) { month in
                        row(month, maximum: maximum)
                            .padding(.horizontal, DesignTokens.cardPadding)
                            .padding(.vertical, DesignTokens.rowPadding)
                        if month.id != visible.last?.id { Divider().padding(.leading, DesignTokens.cardPadding) }
                    }
                }
            }
        }
    }

    private func row(_ month: HistoryMonth, maximum: Double) -> some View {
        VStack(spacing: 8) {
            HStack(alignment: .top) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(month.localDateValue?.formatted(.dateTime.month(.wide).year().locale(locale)) ?? month.month ?? "—")
                        .font(DesignTokens.rowTitle)
                    if let active = month.activeTimeMs {
                        Text(MetricFormatter.duration(milliseconds: active, locale: locale))
                            .font(.caption).foregroundStyle(.secondary)
                    }
                }
                Spacer(minLength: 12)
                VStack(alignment: .trailing, spacing: 3) {
                    Text(month.tokens.map(MetricFormatter.exactTokens) ?? "—").font(DesignTokens.rowValue)
                    Text(month.cost.map {
                        MetricFormatter.historyCostFromUSD($0, unpricedTokens: month.unpricedTokens, currency: preferences.currency)
                    } ?? "—")
                        .font(.caption).foregroundStyle(.secondary)
                }
                .monospacedDigit()
            }
            UsageMeter(value: month.tokens, maximum: maximum, color: DesignTokens.usage)
        }
        .accessibilityElement(children: .combine)
    }
}
