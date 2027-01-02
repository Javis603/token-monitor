import Foundation

nonisolated struct ProviderBalance: Decodable, Sendable {
    let amount: Double?
    let currency: String?
    let todaySpend: Double?
    let weekSpend: Double?
    let monthSpend: Double?
    let allTimeSpend: Double?

    struct Spend {
        let label: String
        let amount: Double
    }

    var spendEntries: [Spend] {
        [("Today", todaySpend), ("Week", weekSpend), ("Month", monthSpend), ("All time", allTimeSpend)]
            .compactMap { label, value in
                guard let value, value.isFinite, value >= 0 else { return nil }
                return Spend(label: label, amount: value)
            }
    }
}
