import Foundation

nonisolated enum UsageRowPresentation {
    static func fraction(_ value: Double?, maximum: Double) -> Double? {
        guard let value, value.isFinite, value >= 0 else { return nil }
        guard maximum.isFinite, maximum > 0, value > 0 else { return 0 }
        // Desktop ranks bars against the largest row, with a 2% floor for nonzero usage.
        return max(0.02, min(1, value / maximum))
    }

    static func maximum(_ values: [Double?]) -> Double {
        values.compactMap { $0 }.filter { $0.isFinite && $0 > 0 }.max() ?? 0
    }

    static func share(_ value: Double, total: Double) -> Double {
        guard value.isFinite, value >= 0, total.isFinite, total > 0 else { return 0 }
        return min(1, value / total)
    }
}

/// Keep the selected measure first in the list, with the other reading underneath.
nonisolated struct UsageAmounts {
    let tokens: Double?
    let cost: Double?
    let unpriced: Double

    func value(_ metric: UsageMetric) -> Double? {
        if metric == .tokens { return tokens }
        return unpriced > 0 && (cost ?? 0) <= 0 ? nil : cost
    }

    func labels(for metric: UsageMetric, currency: AppCurrency) -> (primary: String, detail: String?) {
        let count = tokens.map(MetricFormatter.exactTokens)
        let price = cost.map { MetricFormatter.compactUsageCost($0, unpricedTokens: unpriced, currency: currency) }
        return metric == .tokens ? (count ?? "—", price) : (price ?? "—", count)
    }
}

extension UsagePeriod {
    var amounts: UsageAmounts { UsageAmounts(tokens: totalTokens, cost: costUsd, unpriced: unpricedTokens ?? 0) }
}

extension ProjectUsage {
    var amounts: UsageAmounts { UsageAmounts(tokens: tokens, cost: costUsd, unpriced: unpricedTokens ?? 0) }
}

extension BreakdownEntry {
    var amounts: UsageAmounts { UsageAmounts(tokens: value, cost: cost, unpriced: unpricedTokens) }
}
