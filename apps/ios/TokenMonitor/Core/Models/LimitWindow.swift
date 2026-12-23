import Foundation

nonisolated struct LimitWindow: Decodable, Identifiable, Sendable {
    let kind: String?
    let metric: String?
    var label: String?
    var used: Double?
    var limit: Double?
    var remaining: Double?
    var usedPercent: Double?
    var remainingPercent: Double?
    let resetsAt: String?
    let resetDescription: String?
    let detail: String?
    let currency: String?
    let showMeter: Bool?
    var productId: String? = nil
    var limitId: String? = nil
    var additional: Bool? = nil
    var windowMinutes: Double? = nil
    var source: String? = nil
    var boundaryKind: String? = nil

    func displayLabel(providerID: String?) -> String {
        let explicit = label?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if providerID == "cursor", explicit.lowercased() == "included usage" {
            if kind == "weekly" { return "Weekly" }
            if kind == "billing" { return "Monthly" }
        }
        if !explicit.isEmpty { return explicit }
        switch kind?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "session":
            let fiveHour = ["alibaba", "antigravity", "cline", "commandcode", "kimi", "volcengine", "zai", "zaiteam"]
            return fiveHour.contains(providerID?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? "") ? "5-hour" : "Session"
        case "daily": return "Daily"
        case "weekly": return "Weekly"
        case "billing": return "Monthly"
        default: return "Quota"
        }
    }

    var id: String {
        [productId, limitId, kind, metric, label, additional.map(String.init), windowMinutes.map { String($0) }]
            .compactMap { $0 }
            .joined(separator: ":")
    }

    var isCredits: Bool {
        metric == "credits"
    }

    /// What an even burn through the window would leave now, as desktop's Home
    /// marks it. Only a window of known length that resets has such a pace.
    func paceRemainingPercent(now: Date) -> Double? {
        guard showMeter != false, !isCredits, boundaryKind.map({ $0 == "reset" }) ?? true,
              let windowMinutes, windowMinutes > 0, let reset = Date.hubTimestamp(from: resetsAt) else { return nil }
        let share = reset.timeIntervalSince(now) / (windowMinutes * 60)
        return (0...1).contains(share) ? share * 100 : nil
    }

    var effectiveRemainingPercent: Double? {
        if let remainingPercent {
            return min(100, max(0, remainingPercent))
        }
        if let usedPercent {
            return min(100, max(0, 100 - usedPercent))
        }
        return nil
    }
}
