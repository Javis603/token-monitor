import SwiftUI

enum DashboardPeriod: String, CaseIterable, Identifiable {
    case today, yesterday, week, last7, last30, month, allTime
    var id: Self { self }
    var title: String {
        switch self {
        case .today: "Today"
        case .yesterday: "Yesterday"
        case .week: "This week"
        case .last7: "Last 7 days"
        case .last30: "Last 30 days"
        case .month: "This month"
        case .allTime: "All time"
        }
    }
    var native: UsagePeriodKey? { UsagePeriodKey(rawValue: rawValue) }
}

struct DashboardSnapshot {
    let selection: DashboardPeriod
    let deviceID: String?
    let devices: [DeviceSnapshot]
    let period: UsagePeriod
    let history: UsageHistory
    let messages: Double?
    let activeTimeMs: Double?
}

nonisolated struct DashboardHistorySource: Decodable, Sendable {
    let deviceId: String
    let historyAvailable: Bool?
    let history: UsageHistory?

    var availableHistory: UsageHistory? { historyAvailable == true ? history : nil }
}

nonisolated struct DashboardRangeIndex: Decodable, Sendable {
    struct Range: Decodable, Sendable {
        let start, end: String
        let firstPage, pageCount, sessions, projects: Int
        let totals: UsagePeriod
    }
    let ranges: [String: Range]
    let revision: String
}

nonisolated struct DashboardRangePage: Decodable, Sendable {
    struct Row: Decodable, Sendable {
        let range, key: String
        let session: SessionUsage?
        let project: UsagePeriod.Project?
        init(from decoder: Decoder) throws {
            var tuple = try decoder.unkeyedContainer()
            range = try tuple.decode(String.self)
            let kind = try tuple.decode(String.self)
            key = try tuple.decode(String.self)
            switch kind {
            case "sessions":
                session = try tuple.decode(SessionUsage.self)
                project = nil
            case "projects":
                session = nil
                project = try tuple.decode(UsagePeriod.Project.self)
            default: throw DecodingError.dataCorruptedError(in: tuple, debugDescription: "Unexpected range row")
            }
        }
    }
    let rows: [Row]
}

extension DashboardPeriod {
    /// Desktop sync uses Monday weeks and the collector's calendar, irrespective of the phone's zone.
    nonisolated func dates(ending day: String) -> ClosedRange<String>? {
        guard let date = Date.hubDay(from: day), Self.dayKey(date, zone: .gmt) == day else { return nil }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .gmt
        let offset: Int
        switch self {
        case .allTime: return nil
        case .yesterday: offset = 1
        case .today: offset = 0
        case .week: offset = (calendar.component(.weekday, from: date) + 5) % 7
        case .last7: offset = 6
        case .last30: offset = 29
        case .month: offset = calendar.component(.day, from: date) - 1
        }
        guard let start = calendar.date(byAdding: .day, value: -offset, to: date) else { return nil }
        let key = Self.dayKey(start, zone: .gmt)
        return key...(self == .yesterday ? key : day)
    }

    nonisolated static func dayKey(_ date: Date, zone: TimeZone) -> String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = zone
        let parts = calendar.dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", parts.year!, parts.month!, parts.day!)
    }
}

private extension DeviceSnapshot {
    func periodExpired(_ native: UsagePeriodKey, at now: Date) -> Bool {
        if native == .allTime { return false }
        let end = native == .today ? periodWindows?.today?.endsAt : periodWindows?.month?.endsAt
        if let end = Date.hubTimestamp(from: end) { return now >= end }
        guard let recorded = Date.hubTimestamp(from: updatedAt ?? receivedAt) else { return false }
        let length = native == .today ? 10 : 7
        return DashboardPeriod.dayKey(recorded, zone: .gmt).prefix(length) != DashboardPeriod.dayKey(now, zone: .gmt).prefix(length)
    }

    func currentDay(at now: Date) -> String? {
        guard let today = periodWindows?.today, let key = today.key,
              let end = Date.hubTimestamp(from: today.endsAt) else { return nil }
        if now < end { return key }
        guard let zone = periodWindows?.timeZone.flatMap(TimeZone.init(identifier:)) else { return nil }
        return DashboardPeriod.dayKey(now, zone: zone)
    }
}

struct DashboardScopeReader<Content: View>: View {
    @Environment(TokenMonitorStore.self) private var store
    let period: DashboardPeriod
    let deviceID: String?
    @ViewBuilder let content: (DashboardSnapshot) -> Content

    private struct HistoryKey: Equatable {
        let generation: UUID
        let revision: String?
        let devices: [String]
        let refresh: Int
    }
    private struct RangeKey: Equatable {
        let generation: UUID
        let selection: DashboardPeriod
        let devices: [String]
        let revisions: [String: String]
        let days: [String: String]
        let refresh: Int
    }
    @State private var histories: (HistoryKey, [String: DashboardHistorySource])?
    @State private var ranges: (RangeKey, [String: UsagePeriod])?
    @State private var refresh = 0

    var body: some View {
        TimelineView(.periodic(from: .now, by: 60)) { time in
            let allDevices = store.stats?.sortedDevices ?? []
            let devices = deviceID.map { id in allDevices.filter { $0.id == id } } ?? allDevices
            let ids = devices.map(\.id)
            let historyKey = HistoryKey(generation: store.generation,
                                        revision: store.stats?.deviceHistoryRevision ?? store.stats?.historyRevision,
                                        devices: allDevices.map(\.id), refresh: refresh)
            let days = devices.reduce(into: [String: String]()) { result, device in
                result[device.id] = device.currentDay(at: time.date)
            }
            let rangeKey = RangeKey(generation: store.generation, selection: period, devices: ids,
                                    revisions: (store.stats?.fixedRangeRevisions ?? [:]).filter { ids.contains($0.key) },
                                    days: days, refresh: refresh)
            let sources = histories?.0 == historyKey ? histories?.1 : nil
            let pageData = ranges?.0 == rangeKey ? ranges?.1 : nil
            let snapshot = DashboardSnapshot.make(store: store, selection: period, deviceID: deviceID, devices: devices,
                                                  histories: sources ?? [:], exactRanges: pageData ?? [:],
                                                  days: days, now: time.date)
            content(snapshot)
                .task(id: historyKey) {
                    guard !allDevices.isEmpty,
                          histories?.0 != historyKey else { return }
                    guard let loaded = try? await store.dashboardDevices(), !Task.isCancelled else { return }
                    histories = (historyKey, Dictionary(loaded.map { ($0.deviceId, $0) }, uniquingKeysWith: { first, _ in first }))
                }
                .task(id: period.native == nil ? rangeKey : nil) {
                    guard period.native == nil, !rangeKey.revisions.isEmpty else { return }
                    var loaded: [String: UsagePeriod] = [:]
                    for device in devices {
                        guard !Task.isCancelled else { return }
                        guard let revision = rangeKey.revisions[device.id], let day = days[device.id],
                              let dates = period.dates(ending: day) else { continue }
                        loaded[device.id] = try? await store.dashboardRange(deviceID: device.id, selection: period.rawValue,
                                                                           dates: dates, revision: revision)
                    }
                    if !Task.isCancelled { ranges = (rangeKey, loaded) }
                }
                .onChange(of: store.isRefreshing) { wasRefreshing, isRefreshing in
                    if wasRefreshing && !isRefreshing { refresh += 1 }
                }
        }
    }
}

extension DashboardSnapshot {
    static func make(store: TokenMonitorStore, selection: DashboardPeriod, deviceID: String?, devices: [DeviceSnapshot],
                     histories: [String: DashboardHistorySource], exactRanges: [String: UsagePeriod],
                     days: [String: String], now: Date) -> Self {
        let history = deviceID.map { histories[$0]?.availableHistory ?? .empty } ?? store.currentHistory
        var periods: [String: UsagePeriod] = [:]
        for device in devices {
            if let native = selection.native {
                if !device.periodExpired(native, at: now) {
                    periods[device.id] = device.periods?[native.rawValue]
                }
            } else if let exact = exactRanges[device.id] {
                periods[device.id] = exact
            } else if let daily = histories[device.id]?.availableHistory?.daily, let day = days[device.id], let dates = selection.dates(ending: day) {
                let liveDay = device.periodWindows?.today?.key
                let live = liveDay == day && dates.contains(day) ? device.periods?["today"] : nil
                periods[device.id] = periodFromHistory(daily, dates: dates, today: day, live: live)
            }
        }
        periods = periods.mapValues { store.dashboardDisplayPeriod($0) }
        let usage: UsagePeriod
        if let deviceID {
            usage = periods[deviceID] ?? .unknown
        } else if let native = selection.native {
            let published = Date.hubTimestamp(from: store.stats?.updatedAt)
            let rolledOver = devices.contains { device in
                let account = device.periods?[native.rawValue]
                return ((account?.totalTokens ?? 0) > 0 || (account?.costUsd ?? 0) > 0)
                    && device.periodExpired(native, at: now)
                    && published.map { !device.periodExpired(native, at: $0) } != false
            }
            usage = rolledOver ? .unknown : store.displayPeriod(native)
        } else if periods.count == devices.count, !devices.isEmpty {
            usage = combined(devices.compactMap { periods[$0.id] })
        } else {
            usage = .unknown
        }
        let filteredDevices = devices.map { source in
            var device = source
            device.periods = (device.periods ?? [:]).merging([selection.rawValue: periods[device.id] ?? .unknown]) { _, latest in latest }
            return device
        }
        let metrics: (Double?, Double?)
        if selection == .allTime {
            metrics = (history.summary?.messages, history.summary?.activeTimeMs)
        } else if !devices.isEmpty && devices.allSatisfy({ histories[$0.id]?.availableHistory != nil && days[$0.id] != nil }) {
            let values = devices.map { device -> (Double?, Double?) in
                guard let h = histories[device.id]?.availableHistory, let date = days[device.id] else { return (nil, nil) }
                return activity(in: h, selection: selection, today: date, live: device.periods?["today"])
            }
            metrics = (sum(values.map(\.0)), sum(values.map(\.1)))
        } else if deviceID == nil, selection.native != nil,
                  devices.isEmpty || (days.count == devices.count && Set(days.values).count == 1) {
            // Aggregated calendar rows can only represent all devices' current day when they agree on its key.
            let day = days.values.first ?? DashboardPeriod.dayKey(now, zone: .autoupdatingCurrent)
            metrics = activity(in: history, selection: selection, today: day, live: store.stats?.periods?["today"])
        } else { metrics = (nil, nil) }
        return Self(selection: selection, deviceID: deviceID, devices: filteredDevices, period: usage,
                    history: history, messages: metrics.0, activeTimeMs: metrics.1)
    }

    private static func activity(in history: UsageHistory, selection: DashboardPeriod, today: String,
                                 live: UsagePeriod?) -> (Double?, Double?) {
        guard let dates = selection.dates(ending: today), let daily = history.daily else { return (nil, nil) }
        let rows = daily.filter { $0.date.map(dates.contains) == true }
        guard !rows.isEmpty, !dates.contains(today) || (live?.totalTokens ?? 0) == 0 || rows.contains(where: { $0.date == today })
        else { return (nil, nil) }
        return (sum(rows.map(\.messages)), sum(rows.map(\.activeTimeMs)))
    }

    static func periodFromHistory(_ days: [HistoryDay], dates: ClosedRange<String>, today: String, live: UsagePeriod?) -> UsagePeriod {
        let rows = days.filter { $0.date.map(dates.contains) == true }
        let observed = rows.first { $0.date == today }
        let useLive = dates.contains(today) && live?.totalTokens != nil && (live?.totalTokens ?? 0) >= (observed?.tokens ?? 0)
        var slices = rows.filter { !(useLive && $0.date == today) }.map { row in
            var slice = UsagePeriod(totalTokens: row.tokens, costUsd: row.cost,
                                    cacheReadTokens: nil, cacheWriteTokens: nil, outputTokens: nil,
                                    clients: row.perClient?.compactMapValues(\.tokens), clientCosts: row.perClient?.compactMapValues(\.cost),
                                    models: row.perModel?.compactMapValues(\.tokens), modelCosts: row.perModel?.compactMapValues(\.cost))
            slice.unpricedTokens = row.unpricedTokens
            slice.unclassifiedTokens = row.tokens
            return slice
        }
        if useLive, let live {
            var accounting = live
            accounting.sessions = nil
            accounting.sessionActivity = nil
            accounting.projects = nil
            slices.append(accounting)
        }
        if slices.isEmpty {
            var zero = UsagePeriod.empty
            zero.sessions = nil
            return zero
        }
        return combined(slices)
    }

    private static func sum(_ values: [Double?]) -> Double? {
        guard !values.isEmpty, values.allSatisfy({ $0 != nil }) else { return nil }
        return values.compactMap { $0 }.reduce(0, +)
    }

    static func combined(_ periods: [UsagePeriod]) -> UsagePeriod {
        if periods.count == 1 { return periods[0] }
        func total(_ field: KeyPath<UsagePeriod, Double?>) -> Double? {
            sum(periods.map { $0[keyPath: field] })
        }
        func merged(_ field: KeyPath<UsagePeriod, [String: Double]?>) -> [String: Double]? {
            let maps = periods.compactMap { $0[keyPath: field] }
            guard !maps.isEmpty else { return nil }
            return maps.reduce(into: [:]) { result, entry in result.merge(entry, uniquingKeysWith: +) }
        }
        var result = UsagePeriod(totalTokens: total(\.totalTokens), costUsd: total(\.costUsd),
                                 cacheReadTokens: total(\.cacheReadTokens), cacheWriteTokens: total(\.cacheWriteTokens),
                                 outputTokens: total(\.outputTokens), clients: merged(\.clients), clientCosts: merged(\.clientCosts),
                                 models: merged(\.models), modelCosts: merged(\.modelCosts))
        result.unclassifiedTokens = periods.compactMap(\.unclassifiedTokens).reduce(0, +)
        result.unpricedTokens = periods.compactMap(\.unpricedTokens).reduce(0, +)
        result.clientUnpricedTokens = merged(\.clientUnpricedTokens)
        result.modelUnpricedTokens = merged(\.modelUnpricedTokens)
        if periods.allSatisfy({ $0.projects != nil }) {
            var projects: [String: UsagePeriod.Project] = [:]
            for period in periods {
                for (key, project) in period.projects ?? [:] {
                    if let existing = projects[key] {
                        projects[key] = .init(label: existing.label ?? project.label,
                                              tokens: sum([existing.tokens, project.tokens]))
                    } else { projects[key] = project }
                }
            }
            result.projects = projects
        }
        if periods.allSatisfy({ $0.sessions != nil }) {
            // Keep device rows separate when independent collectors happen to report a common accounting key.
            let entries = periods.enumerated().flatMap { idx, period in
                (period.sessions ?? [:]).map { (idx, $0.key, period.sessionWithActivity($0.key, $0.value)) }
            }
            result.sessions = Dictionary(uniqueKeysWithValues: entries.map { idx, key, value in
                ("\(idx):\(key)", value)
            })
        }
        return result
    }
}
