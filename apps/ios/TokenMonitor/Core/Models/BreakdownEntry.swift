import Foundation

nonisolated struct BreakdownEntry: Identifiable, Sendable {
    let id: String
    let value: Double
    let cost: Double?
    var unpricedTokens: Double = 0

    /// Largest first; equal values keep a stable, name-based order.
    static func ranksBefore(_ lhs: Self, _ rhs: Self) -> Bool {
        lhs.value == rhs.value ? lhs.id < rhs.id : lhs.value > rhs.value
    }

    /// Token counts by tool or model, without costs.
    static func ranked(_ values: [String: Double]) -> [Self] {
        values.filter { !$0.key.isEmpty && $0.value.isFinite && $0.value > 0 }
            .map { Self(id: $0.key, value: $0.value, cost: nil) }
            .sorted(by: ranksBefore)
    }
}
