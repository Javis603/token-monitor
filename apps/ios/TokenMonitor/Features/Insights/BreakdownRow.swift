import SwiftUI

struct BreakdownRow: View {
    @Environment(AppPreferences.self) private var preferences
    let kind: BreakdownKind
    let id: String
    let amounts: UsageAmounts
    let total: Double?
    let maximum: Double
    var metric = UsageMetric.tokens

    var body: some View {
        let labels = amounts.labels(for: metric, currency: preferences.currency)
        let value = amounts.value(metric)
        UsageRow(
            title: kind.displayName(for: id),
            value: labels.primary,
            valueDetail: labels.detail,
            meter: .init(value: value, maximum: maximum, color: kind.color(for: id))
        ) {
            BrandMark(asset: kind.assetName(for: id))
        } detail: {
            if let total, let value, metric == .tokens || amounts.unpriced == 0 {
                Text(MetricFormatter.percent(UsageRowPresentation.share(value, total: total) * 100))
            }
        } status: {
            EmptyView()
        }
    }
}

extension BreakdownRow {
    init(kind: BreakdownKind, entry: BreakdownEntry, total: Double?, maximum: Double) {
        self.init(kind: kind, id: entry.id, amounts: entry.amounts, total: total, maximum: maximum)
    }
}
