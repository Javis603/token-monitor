import Foundation

nonisolated struct DeviceSnapshot: Decodable, Identifiable, Sendable {
    let deviceId: String?
    var name: String? = nil
    let hostname: String?
    let platform: String?
    let osName: String?
    let osVersion: String?
    let agentVersion: String?
    let updatedAt: String?
    let receivedAt: String?
    let ageMs: Double?
    let stale: Bool?
    struct Window: Decodable, Sendable {
        struct Day: Decodable, Sendable { let key: String?; let endsAt: String? }
        let timeZone: String?
        let today: Day?
        var month: Day? = nil
    }
    var allTimeProjectsOmitted: Bool? = nil
    var allTimeProjectsIncomplete: Bool? = nil
    var periodProjectsOmitted: [String: Int]? = nil
    var sessionDetailsOmitted: [String: Int]? = nil
    var projectsEnabled: Bool? = nil
    var historyAvailable: Bool? = nil
    var history: UsageHistory? = nil
    var pendingAntigravityActivity: [String: String]? = nil
    var periodWindows: Window? = nil
    var periods: [String: UsagePeriod]?

    var id: String {
        deviceId ?? hostname ?? "unknown-device"
    }

    var displayName: String {
        if let candidate = [name, hostname].compactMap({ $0?.trimmingCharacters(in: .whitespacesAndNewlines) })
            .first(where: { !$0.isEmpty }) {
            return candidate
        }
        return id
    }

    enum CodingKeys: String, CodingKey {
        case deviceId, hostname, platform, osName, osVersion, agentVersion
        case updatedAt, receivedAt, ageMs, stale, periods, periodWindows, pendingAntigravityActivity, historyAvailable, history
        case sessionDetailsOmitted, periodProjectsOmitted, allTimeProjectsOmitted, allTimeProjectsIncomplete, projectsEnabled
        case name = "displayName"
    }

    /// The Hub keeps raw snapshots on each device after excluding an expired
    /// Today/Month contribution from the top-level aggregate.
    func periodExpired(_ period: UsagePeriodKey, at now: Date) -> Bool {
        guard period == .today || period == .month else { return false }
        let window = period == .today ? periodWindows?.today : periodWindows?.month
        if let endsAt = Date.hubTimestamp(from: window?.endsAt) { return now >= endsAt }
        guard let recorded = Date.hubTimestamp(from: updatedAt ?? receivedAt) else { return false }
        var utc = Calendar(identifier: .gregorian)
        utc.timeZone = .gmt
        return !utc.isDate(now, equalTo: recorded, toGranularity: period == .today ? .day : .month)
    }

    func period(_ key: UsagePeriodKey) -> UsagePeriod {
        periods?[key.rawValue] ?? .unknown
    }
}
