import Foundation

/// Which tools a chart names. Four fit a legend, so a longer list keeps its
/// three largest and folds the rest into Other.
nonisolated struct UsageComposition: Equatable, Sendable {
    struct Share: Identifiable, Equatable, Sendable {
        /// Nil is everything the leaders leave over.
        let client: String?
        let value: Double
        var unpricedTokens = 0.0

        var id: String { client ?? "" }
    }

    let leaders: [String]
    let hasOther: Bool

    var isEmpty: Bool { leaders.isEmpty }

    /// `period` ranks first, so the legend leads with what the page is showing.
    static func make(bars: [UsageBar], metric: UsageMetric, period: [String: Double]? = nil) -> UsageComposition {
        let charted = bars.reduce(into: [String: Double]()) { totals, bar in
            for (client, value) in bar.values(metric) { totals[client, default: 0] += value }
        }
        let shown = (period ?? [:]).filter { $0.value.isFinite && $0.value > 0 }
        let ranked = Set(charted.keys).union(shown.keys).sorted { lhs, rhs in
            let left = (shown[lhs] ?? 0, charted[lhs] ?? 0), right = (shown[rhs] ?? 0, charted[rhs] ?? 0)
            return left == right ? lhs < rhs : left > right
        }
        let leaders = Array(ranked.prefix(ranked.count > 4 ? 3 : 4))
        let composition = UsageComposition(leaders: leaders, hasOther: false)
        return UsageComposition(leaders: leaders, hasOther: ranked.count > leaders.count || bars.contains { bar in
            composition.shares(of: bar, metric: metric).contains { $0.client == nil }
        })
    }

    func shares(of bar: UsageBar, metric: UsageMetric) -> [Share] {
        if metric == .cost { return shares(of: [bar], metric: metric) }
        return shares(of: bar.values(metric), total: bar.value(metric))
    }

    func shares(of bars: [UsageBar], metric: UsageMetric) -> [Share] {
        let values = bars.reduce(into: [String: Double]()) { totals, bar in
            for (client, value) in bar.values(metric) { totals[client, default: 0] += value }
        }
        var result = shares(of: values, total: bars.compactMap { $0.value(metric) }.reduce(0, +))
        guard metric == .cost else { return result }

        // A day with no priced cost still contributes to the range's uncertainty.
        // Group by the same legend keys, including nil for Other.
        var unpriced: [String?: Double] = [:]
        for bar in bars {
            var attributed = 0.0
            for (client, usage) in bar.clients {
                guard let count = usage.unpricedTokens, count > 0 else { continue }
                unpriced[leaders.contains(client) ? client : nil, default: 0] += count
                attributed += count
            }
            if let total = bar.unpricedTokens, total > attributed {
                unpriced[nil, default: 0] += total - attributed
            }
        }
        for index in result.indices {
            result[index].unpricedTokens = unpriced[result[index].client] ?? 0
        }
        return result
    }

    /// Leaders in order, then whatever the total holds beyond them.
    func shares(of values: [String: Double], total: Double?) -> [Share] {
        var shares = leaders.compactMap { client in
            values[client].flatMap { $0 > 0 ? Share(client: client, value: $0) : nil }
        }
        let named = shares.reduce(0) { $0 + $1.value }
        // Rounding between a total and its parts is not a tool.
        if let total, total > 0, total - named > total * 0.001 { shares.append(Share(client: nil, value: total - named)) }
        return shares
    }
}
