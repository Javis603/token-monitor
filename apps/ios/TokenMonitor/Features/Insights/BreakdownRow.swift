import SwiftUI

struct BreakdownRow: View {
    @Environment(AppPreferences.self) private var preferences
    let kind: BreakdownKind
    let entry: BreakdownEntry
    let total: Double?
    let maximum: Double

    var body: some View {
        UsageRow(
            title: kind.displayName(for: entry.id),
            value: MetricFormatter.exactTokens(entry.value),
            valueDetail: entry.cost.map {
                MetricFormatter.compactUsageCost($0, unpricedTokens: entry.unpricedTokens, currency: preferences.currency)
            },
            meter: .init(value: entry.value, maximum: maximum, color: kind.color(for: entry.id))
        ) {
            BrandMark(asset: kind.assetName(for: entry.id))
        } detail: {
            if let total {
                Text(MetricFormatter.percent(UsageRowPresentation.share(entry.value, total: total) * 100))
            }
        } status: {
            EmptyView()
        }
    }
}
