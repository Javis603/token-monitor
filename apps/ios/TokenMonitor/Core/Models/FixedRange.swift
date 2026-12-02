import Foundation

nonisolated struct FixedRangeIndex: Decodable {
    struct Slice: Decodable {
        let start, end: String
        let projects: Int?
        let firstPage, pageCount, sessions: Int
        let totals: UsagePeriod
    }
    let revision: String
    let ranges: [String: Slice]
}

nonisolated struct FixedRangePage: Decodable {
    struct Row: Decodable {
        let range, key: String
        let project: ProjectUsage?
        let session: SessionUsage?

        init(from decoder: Decoder) throws {
            var tuple = try decoder.unkeyedContainer()
            range = try tuple.decode(String.self)
            let kind = try tuple.decode(String.self)
            key = try tuple.decode(String.self)
            project = kind == "projects" ? try tuple.decode(ProjectUsage.self) : nil
            session = kind == "sessions" ? try tuple.decode(SessionUsage.self) : nil
        }
    }
    let rows: [Row]
}

nonisolated extension UsagePeriod {
    static func aggregateFixedRange(_ periods: [String: UsagePeriod]) -> UsagePeriod {
        guard !periods.isEmpty else { return .unknown }
        func sum(_ path: KeyPath<UsagePeriod, Double?>) -> Double? {
            let numbers = periods.values.compactMap { $0[keyPath: path] }
            return numbers.count == periods.count ? numbers.reduce(0, +) : nil
        }
        func buckets(_ path: KeyPath<UsagePeriod, [String: Double]?>) -> [String: Double] {
            periods.values.reduce(into: [:]) { result, period in
                for (key, value) in period[keyPath: path] ?? [:] { result[key, default: 0] += value }
            }
        }
        var usage = UsagePeriod(totalTokens: sum(\.totalTokens), costUsd: sum(\.costUsd),
            cacheReadTokens: sum(\.cacheReadTokens), cacheWriteTokens: sum(\.cacheWriteTokens),
            outputTokens: sum(\.outputTokens), clients: buckets(\.clients), clientCosts: buckets(\.clientCosts),
            models: buckets(\.models), modelCosts: buckets(\.modelCosts))
        usage.unclassifiedTokens = periods.values.compactMap(\.unclassifiedTokens).reduce(0, +)
        usage.unpricedTokens = periods.values.compactMap(\.unpricedTokens).reduce(0, +)
        usage.clientUnpricedTokens = buckets(\.clientUnpricedTokens)
        usage.modelUnpricedTokens = buckets(\.modelUnpricedTokens)
        usage.timedOutputTokens = sum(\.timedOutputTokens)
        usage.timedDurationMs = sum(\.timedDurationMs)
        usage.capabilities = .init(tokenComponents: periods.values.allSatisfy { $0.capabilities?.tokenComponents == true },
                                   throughput: periods.values.allSatisfy { $0.capabilities?.throughput == true })
        var sessions: [String: SessionUsage] = [:]
        let keys = periods.values.flatMap { Array(($0.sessions ?? [:]).keys) }
        let counts = keys.reduce(into: [String: Int]()) { $0[$1, default: 0] += 1 }
        for (device, period) in periods {
            for (key, value) in period.sessions ?? [:] {
                var row = value
                if periods.count > 1 {
                    row.groupingSource = device
                    if let parent = row.parentKey {
                        let localKey = String(parent.dropFirst("session:".count))
                        if period.sessions?[localKey] == nil || (counts[localKey] ?? 0) > 1 {
                            row.scopedParentKey = "session:\(device.utf8.count):\(device):\(localKey)"
                        }
                    }
                }
                // Preserve canonical parent links except where two devices own
                // the same key; those rows retain distinct source labels.
                let identity = counts[key] == 1 ? key : "\(device.utf8.count):\(device):\(key)"
                sessions[identity] = row
            }
        }
        usage.projectDetailsUnavailable = periods.values.contains { $0.projectDetailsUnavailable == true }
        usage.historyOnlyDetails = periods.values.contains { $0.historyOnlyDetails == true }
        var projects: [String: ProjectUsage] = [:]
        for source in periods.values {
            for (key, project) in source.projects ?? [:] {
                if projects[key] == nil { projects[key] = project } else { projects[key]?.add(project) }
            }
        }
        usage.projects = projects
        usage.sessions = sessions
        usage.sessionDetailsOmitted = periods.values.compactMap(\.sessionDetailsOmitted).reduce(0, +)
        return usage
    }
}

nonisolated extension DeviceSnapshot {
    func rangeDates(_ period: UsagePeriodKey, now: Date) -> (start: String, end: String)? {
        guard let day = periodWindows?.today, let key = day.key, let date = Date.hubDay(from: key),
              let endsAt = Date.hubTimestamp(from: day.endsAt) else { return nil }
        if now < endsAt { return period.window(now: date, zone: .gmt) }
        guard let zone = periodWindows?.timeZone.flatMap(TimeZone.init(identifier:)) else { return nil }
        return period.window(now: now, zone: zone)
    }

    func historyRange(_ period: UsagePeriodKey, now: Date) -> UsagePeriod? {
        guard historyAvailable == true, let history, let daily = history.daily,
              let window = rangeDates(period, now: now) else { return nil }
        var days: [String: UsagePeriod] = [:]
        for day in (history.dailyTotals ?? []) + daily {
            if let date = day.date, date >= window.start, date <= window.end { days[date] = day.usage }
        }
        if let date = periodWindows?.today?.key, date >= window.start, date <= window.end,
           let live = periods?["today"], let tokens = live.totalTokens, tokens >= (days[date]?.totalTokens ?? 0) {
            days[date] = live
        }
        var usage = days.isEmpty ? UsagePeriod.empty : UsagePeriod.aggregateFixedRange(days)
        usage.sessions = nil
        usage.historyOnlyDetails = (usage.totalTokens ?? 0) > 0
        return usage
    }
}
