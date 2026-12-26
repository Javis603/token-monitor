import SwiftUI

struct SubscriptionRow: View {
    @Environment(\.locale) private var locale
    let record: SharedSubscription
    let today: String

    var body: some View {
        HStack(alignment: .top, spacing: UsageRowMetrics.markSpacing) {
            mark
            VStack(alignment: .leading, spacing: 3) {
                Text(verbatim: record.displayName).font(DesignTokens.rowTitle)
                Text(verbatim: detail).font(.caption).foregroundStyle(.secondary)
            }
            Spacer(minLength: 8)
            VStack(alignment: .trailing, spacing: 3) {
                Text(verbatim: amount ?? "—").font(DesignTokens.rowValue)
                Text(cadence).font(.caption).foregroundStyle(.secondary)
            }
            .monospacedDigit()
        }
        .accessibilityElement(children: .combine)
        .alignmentGuide(.listRowSeparatorLeading) { _ in UsageRowMetrics.markColumn }
    }

    @ViewBuilder private var mark: some View {
        if record.customName?.isEmpty == false {
            Image(systemName: "creditcard").frame(width: UsageRowMetrics.markSize, height: UsageRowMetrics.markSize)
        } else {
            ProviderMark(provider: record.provider, size: UsageRowMetrics.markSize)
        }
    }

    private var plan: SubscriptionPlan? { record.displayPlan(on: today) }
    private var latestTopUp: SharedSubscription.TopUp? { record.topUps?.max { $0.date < $1.date } }

    private var detail: String {
        [record.isTopUp ? String(localized: "Top-ups", locale: locale) : plan?.planName,
         record.isTopUp ? latestTopUp.map { BillingDay.label($0.date, locale: locale) } : record.nextRenewal(today: today).map { String(localized: "Renews \(BillingDay.label($0, locale: locale))", locale: locale) }]
            .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
    }

    private var amount: String? {
        if record.isTopUp { return latestTopUp.map { MetricFormatter.currency($0.amountMinor / 100, code: record.currency) } }
        guard let plan, let amount = plan.amountMinor, amount.isFinite, amount >= 0 else { return nil }
        return MetricFormatter.currency(amount / 100, code: plan.currency)
    }

    private var cadence: LocalizedStringKey {
        if record.isTopUp { return "Latest" }
        guard let plan else { return "" }
        let count = min(24, max(1, plan.intervalCount ?? 1))
        if count == 1 { return plan.interval == "year" ? "Billed yearly" : "Billed monthly" }
        return plan.interval == "year" ? "Every \(count) years" : "Every \(count) months"
    }
}
