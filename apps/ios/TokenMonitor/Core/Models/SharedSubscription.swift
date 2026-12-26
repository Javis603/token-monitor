import Foundation

/// Billing metadata from the shared Hub document, not usage costs. Accounting
/// follows src/shared/subscriptionDisplay.js.
nonisolated struct SharedSubscription: Decodable, Identifiable, Sendable {
    struct Binding: Decodable, Sendable {
        let profileName: String?
        let accountKey: String?
        let accountEmail: String?
    }

    struct TopUp: Decodable, Identifiable, Sendable {
        let id: String
        let date: String
        let amountMinor: Double
    }

    let id: String
    let provider: String
    let kind: String?
    let binding: Binding?
    /// Display text for a record that is deliberately not tied to an account.
    let customAccountName: String?
    /// Name of a service the desktop catalog does not know.
    let customName: String?
    let currency: String
    let topUps: [TopUp]?
    let note: String?
    /// Plan history, oldest first. A version 1 record has a single plan, spelled
    /// out in its own fields.
    let plans: [SubscriptionPlan]

    private enum CodingKeys: String, CodingKey {
        case id, provider, kind, binding, customAccountName, customName, currency, topUps, note, periods
    }

    init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        provider = try values.decode(String.self, forKey: .provider)
        kind = try values.decodeIfPresent(String.self, forKey: .kind)
        binding = try values.decodeIfPresent(Binding.self, forKey: .binding)
        customAccountName = try values.decodeIfPresent(String.self, forKey: .customAccountName)
        customName = try values.decodeIfPresent(String.self, forKey: .customName)
        currency = try values.decode(String.self, forKey: .currency)
        topUps = try values.decodeIfPresent([TopUp].self, forKey: .topUps)
        note = try values.decodeIfPresent(String.self, forKey: .note)
        let periods = try values.decodeIfPresent([SubscriptionPlan].self, forKey: .periods) ?? []
        if kind == "topup" { plans = [] }
        else { plans = periods.isEmpty ? [try SubscriptionPlan(from: decoder)] : periods }
    }

    var isTopUp: Bool { kind == "topup" }

    var displayName: String {
        if let customName, !customName.isEmpty { return customName }
        return ProviderPresentation.displayName(for: provider)
    }

    func activePlan(on today: String) -> SubscriptionPlan? {
        plans.last { $0.isActive(on: today) }
    }

    /// The running plan, else the next to start, else the last it had.
    func displayPlan(on today: String) -> SubscriptionPlan? {
        activePlan(on: today) ?? plans.first { ($0.startDate ?? "") > today } ?? plans.last
    }

    func nextRenewal(today: String) -> String? {
        guard BillingDay.valid(today) != nil, let plan = activePlan(on: today) ?? plans.last else { return nil }
        // A plan that ends the day another starts is a switch, not an end.
        if let stop = plan.coverageStop, plans.contains(where: { $0.startDate == stop }) {
            return plan.scheduledRenewal(onOrAfter: today).map { min($0, stop) } ?? stop
        }
        guard plan.autoRenew != false, let renewal = plan.scheduledRenewal(onOrAfter: today) else { return nil }
        return plan.coverageStop.map { renewal < $0 } ?? true ? renewal : nil
    }

    var coverageStop: String? { plans.last?.coverageStop }

    /// This month's cost in USD, nil when it cannot be converted.
    func monthlyAmountUSD(today: String) -> Double? {
        if isTopUp {
            let entries = topUps ?? []
            guard entries.allSatisfy({ BillingDay.valid($0.date) != nil && $0.amountMinor.isFinite && $0.amountMinor >= 0 }) else { return nil }
            let paid = entries.filter { $0.date.prefix(7) == today.prefix(7) }.reduce(0) { $0 + $1.amountMinor }
            return Self.usd(minor: paid, currency: currency)
        }
        guard let plan = activePlan(on: today) else { return 0 }
        guard let amount = plan.amountMinor else { return nil }
        return Self.usd(minor: amount / Double(plan.months), currency: plan.currency)
    }

    private static func usd(minor: Double, currency: String) -> Double? {
        guard let currency = AppCurrency(rawValue: currency), minor.isFinite, minor >= 0 else { return nil }
        return minor / 100 / currency.rateFromUSD
    }
}
