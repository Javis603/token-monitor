import SwiftUI

/// Heads a usage list with the dates it covers and what they add up to.
struct PeriodSectionHeader: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Binding var period: UsagePeriodKey
    let reading: String?

    var body: some View {
        let stacked = dynamicTypeSize.isAccessibilitySize
        let layout = stacked
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
            : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 12))
        layout {
            PeriodVariantMenu(selection: $period)
            if !stacked, period.scope.variants.count == 1 { Spacer(minLength: 0) }
            if let reading {
                Text(verbatim: reading).monospacedDigit().lineLimit(1).minimumScaleFactor(0.6)
            }
        }
        .font(.subheadline)
        .textCase(nil)
    }
}

extension PeriodSectionHeader {
    /// The page-wide period and its total tokens.
    init(store: TokenMonitorStore) {
        @Bindable var store = store
        self.init(period: $store.selectedPeriod, reading: store.currentPeriod.totalTokens.map(MetricFormatter.exactTokens))
    }
}
