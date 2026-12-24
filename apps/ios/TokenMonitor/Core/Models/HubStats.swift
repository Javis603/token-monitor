import Foundation

nonisolated struct HubStats: Decodable, Sendable {
    let updatedAt: String?
    var periods: [String: UsagePeriod]?
    var devices: [DeviceSnapshot]?
    var limits: LimitsSummary?
    let historyPreview: UsageHistory?
    let historyRevision: String?
    let staleAfterMs: Double?
    let projectsIncomplete: Bool?
    var syncSettingsRevisions: [String: Int]? = nil
    var deviceHistoryRevision: String? = nil
    var allTimeProjectRevisions: [String: String]? = nil
    var sessionDetailsOmitted: [String: Int]? = nil
    var periodProjectsOmitted: [String: Int]? = nil
    var fixedRangeRevisions: [String: String]? = nil
    var grokBotSessionIds: [String]? = nil
    var subscriptionsUpdatedAt: String? = nil

    func sourceUpdatedAt(now: Date = .now) -> Date? {
        let sources = devices ?? []
        if !sources.isEmpty {
            return sources.compactMap { Date.hubTimestamp(from: $0.updatedAt) }
                .filter { $0 <= now }.max()
        }
        guard let date = Date.hubTimestamp(from: updatedAt), date <= now else { return nil }
        return date
    }

    var allSourcesStale: Bool? {
        guard let devices, !devices.isEmpty else { return nil }
        if devices.contains(where: { $0.stale == false }) { return false }
        return devices.allSatisfy { $0.stale == true } ? true : nil
    }

    func period(_ key: UsagePeriodKey) -> UsagePeriod {
        periods?[key.rawValue] ?? .unknown
    }

    var sortedDevices: [DeviceSnapshot] {
        (devices ?? []).sorted { lhs, rhs in
            let lhsStale = lhs.stale == true
            let rhsStale = rhs.stale == true
            if lhsStale != rhsStale {
                return !lhsStale
            }
            return lhs.displayName.localizedStandardCompare(rhs.displayName) == .orderedAscending
        }
    }

    func usageDevices(for period: UsagePeriodKey, now: Date = .now) -> [DeviceSnapshot] {
        (devices ?? []).map { original in
            var device = original
            if device.periods?[period.rawValue] != nil, device.periodExpired(period, at: now) {
                device.periods?[period.rawValue] = .empty
            }
            return device
        }.sorted { lhs, rhs in
            let left = lhs.period(period).totalTokens
            let right = rhs.period(period).totalTokens
            let leftValue = left.flatMap { $0.isFinite && $0 >= 0 ? $0 : nil }
            let rightValue = right.flatMap { $0.isFinite && $0 >= 0 ? $0 : nil }
            if leftValue != rightValue { return (leftValue ?? -1) > (rightValue ?? -1) }
            if (lhs.stale == true) != (rhs.stale == true) { return lhs.stale != true }
            return lhs.id < rhs.id
        }
    }

    /// Display order for every limits surface: the user's order over the
    /// desktop catalog default, minus hidden providers.
    func orderedLimits(
        order: [String],
        hidden: Set<String> = []
    ) -> [LimitProvider] {
        LimitProviderOrder.ordered(
            limits?.providers ?? [],
            order: order,
            hidden: hidden
        )
    }

    /// Lowest-remaining-first; kept only for the "Auto — most constrained"
    /// Live Activity/widget selection.
    var sortedLimits: [LimitProvider] {
        (limits?.providers ?? []).sorted { lhs, rhs in
            switch (lhs.lowestRemainingPercent, rhs.lowestRemainingPercent) {
            case let (left?, right?) where left != right:
                return left < right
            case (_?, nil):
                return true
            case (nil, _?):
                return false
            default:
                return lhs.accountTitle.localizedStandardCompare(rhs.accountTitle) == .orderedAscending
            }
        }
    }
}

extension HubStats {
    mutating func includePendingActivity(now: Date = .now) {
        guard var today = periods?["today"] else { return }
        let measured = today.sessions ?? [:]
        var sessions = measured
        for device in devices ?? [] {
            for (id, observedAt) in device.pendingAntigravityActivity ?? [:] {
                let key = "antigravity:\(id)"
                let live = LiveSessionActivity(state: "running", observedAt: observedAt)
                guard measured[key] == nil || measured[key]?.isArchived == true,
                      live.expiryAt(now: now) != nil,
                      live.canReplace(sessions[key]?.liveActivity, now: now) else { continue }
                var row = measured[key] ?? SessionUsage(client: "antigravity", sessionId: id, title: nil, projectLabel: nil,
                    totalTokens: 0, costUsd: 0, messageCount: nil, outputTokens: nil,
                    timedOutputTokens: nil, timedDurationMs: nil, lastUsedAt: nil, startedAt: observedAt,
                    contextTokens: nil, contextWindow: nil, turnEnded: nil, tokenDataUnavailable: true)
                // The retained accounting record can belong to a previous
                // archived run. Only the new ACP lease proves it is active.
                row.archived = false
                row.deleted = false
                row.sourceDeleted = false
                row.startedAt = row.startedAt ?? observedAt
                row.liveActivity = live
                row.native = true
                row.sourceDeviceID = device.id
                row.sourceDeviceName = device.displayName
                sessions[key] = row
            }
        }
        today.sessions = sessions
        periods?["today"] = today
    }
}

extension HubStats {
    /// Replace each recovered device's inline project contribution as a whole.
    /// Daily pages contain complete project totals, including inline sessions.
    mutating func recoverPeriodDetails(_ key: UsagePeriodKey, readings: [String: UsagePeriod],
                                       now: Date = .now) -> [String: [String]] {
        let name = key.rawValue
        guard var usage = periods?[name] else { return [:] }
        var remaining = sessionDetailsOmitted?[name] ?? 0
        var owners: [String: [String]] = [:]
        var projects: [String: ProjectUsage] = [:]
        var remainingProjects = periodProjectsOmitted?[name] ?? 0
        var projectsIncomplete = false
        for device in devices ?? [] where !device.periodExpired(key, at: now) {
            let inline = device.period(key)
            var deviceProjects = inline.projects
            let reading = readings[device.id]
            let omittedProjects = device.periodProjectsOmitted?[name] ?? 0
            let expected = device.sessionDetailsOmitted?[name] ?? 0
            if expected > 0 {
                let missing = reading?.sessions?.filter { inline.sessions?[$0.key] == nil }
                if let reading, (reading.sessionDetailsOmitted ?? 0) == 0,
                   let missing, missing.count <= expected {
                    remaining -= missing.count
                    for (id, row) in missing {
                        owners[id, default: []].append(device.id)
                        if let prior = usage.sessions?[id] {
                            // A local pending overlay is not measured accounting.
                            var combined = prior.combiningUsage(with: row)
                            if prior.native == true, prior.liveActivity?.expiryAt(now: now) != nil {
                                combined.native = true
                                combined.liveActivity = prior.liveActivity
                                combined.archived = false
                                combined.deleted = false
                                combined.sourceDeleted = false
                            }
                            usage.sessions?[id] = combined
                        } else {
                            if usage.sessions == nil { usage.sessions = [:] }
                            usage.sessions?[id] = row
                        }
                    }
                }
            }
            // A source may omit its project rollup independently of its
            // sessions. The explicit count describes the entire removed map.
            if omittedProjects > 0 || expected > 0 {
                if let reading, let full = reading.projects, reading.projectDetailsUnavailable != true,
                   omittedProjects == 0 || full.count == omittedProjects {
                    deviceProjects = full
                    remainingProjects -= omittedProjects
                } else { projectsIncomplete = true }
            }
            for (id, row) in deviceProjects ?? [:] {
                if projects[id] == nil { projects[id] = row } else { projects[id]?.add(row) }
            }
        }
        usage.projects = projects
        usage.projectDetailsUnavailable = projectsIncomplete || remainingProjects > 0
        usage.sessionDetailsOmitted = max(0, remaining)
        periodProjectsOmitted?[name] = max(0, remainingProjects)
        periods?[name] = usage
        sessionDetailsOmitted?[name] = usage.sessionDetailsOmitted
        return owners
    }

    /// A background launch has no foreground range loader. Recover the same
    /// revision-pinned source pages before publishing its system snapshots.
    mutating func recoverSystemSurfaceDetails(client: any HubDataClient, configuration: HubConfiguration,
                                              now: Date = .now) async {
        for key in [UsagePeriodKey.today, .month] where (sessionDetailsOmitted?[key.rawValue] ?? 0) > 0 {
            var readings: [String: UsagePeriod] = [:]
            for device in devices ?? [] where (device.sessionDetailsOmitted?[key.rawValue] ?? 0) > 0 {
                guard !Task.isCancelled else { return }
                guard !device.periodExpired(key, at: now), let rev = fixedRangeRevisions?[device.id] else { continue }
                readings[device.id] = try? await client.fetchFixedRange(key, device: device, revision: rev,
                                                                        now: now, configuration: configuration)
            }
            _ = recoverPeriodDetails(key, readings: readings, now: now)
        }
    }
}
