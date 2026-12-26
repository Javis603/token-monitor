import Foundation

/// One price-and-cadence stretch of a subscription. The schedule mirrors
/// `periodSchedule` in src/shared/subscriptionDisplay.js.
nonisolated struct SubscriptionPlan: Decodable, Sendable {
    let planName: String?
    let amountMinor: Double?
    let currency: String
    let interval: String?
    let intervalCount: Int?
    let startDate: String?
    let autoRenew: Bool?
    let nextRenewalOverride: String?
    let endDate: String?

    var months: Int { min(24, max(1, intervalCount ?? 1)) * (interval == "year" ? 12 : 1) }

    /// The boundary where charges stop for good; the renewal on it never happens.
    var coverageStop: String? {
        if let end = BillingDay.valid(endDate) { return end }
        guard autoRenew == false, let startDate else { return nil }
        return BillingDay.adding(months: months, to: startDate)
    }

    func isActive(on today: String) -> Bool {
        if let start = BillingDay.valid(startDate), start > today { return false }
        return coverageStop.map { $0 > today } ?? true
    }

    /// The first scheduled charge on or after `today`, ignoring whether the plan
    /// still renews. A moved renewal becomes the new anchor from its date on.
    func scheduledRenewal(onOrAfter today: String) -> String? {
        guard let start = BillingDay.valid(startDate) else { return BillingDay.valid(nextRenewalOverride).flatMap { $0 >= today ? $0 : nil } }
        let moved = movedRenewal(start: start)
        for index in 0..<1200 {
            let charge = if let moved, index >= moved.index {
                BillingDay.adding(months: (index - moved.index) * months, to: moved.day)
            } else {
                BillingDay.adding(months: index * months, to: start)
            }
            guard let charge else { return nil }
            if charge >= today { return charge }
        }
        return nil
    }

    /// Which charge a moved date stands in for: the renewal nearest to it.
    private func movedRenewal(start: String) -> (index: Int, day: String)? {
        guard let day = BillingDay.valid(nextRenewalOverride), day > start else { return nil }
        if let stop = coverageStop, BillingDay.valid(endDate) == nil || day >= stop { return nil }
        var index = 1
        while index < 1200, let next = BillingDay.adding(months: (index + 1) * months, to: start), next <= day { index += 1 }
        guard let before = BillingDay.adding(months: index * months, to: start), before <= day,
              let after = BillingDay.adding(months: (index + 1) * months, to: start),
              let toBefore = BillingDay.days(from: before, to: day), let toAfter = BillingDay.days(from: day, to: after)
        else { return (index, day) }
        return (toBefore <= toAfter ? index : index + 1, day)
    }
}
