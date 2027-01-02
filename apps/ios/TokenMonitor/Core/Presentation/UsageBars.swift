import SwiftUI

nonisolated enum UsageMetric: String, CaseIterable, Identifiable, Sendable {
    case tokens
    case cost

    var id: Self { self }

    var label: LocalizedStringKey {
        switch self {
        case .tokens: "Tokens"
        case .cost: "Cost"
        }
    }
}

/// One calendar bucket of a usage chart. A nil value is a missing day, which is
/// different from a day without usage.
nonisolated struct UsageBar: Identifiable, Equatable, Sendable {
    let start: Date
    var tokens: Double?
    var cost: Double?
    var unpricedTokens: Double?
    var isOpen = false
    /// Inside the period the page is showing.
    var inPeriod = true
    var clients: [String: HistoryDay.Attribution] = [:]

    var id: Date { start }

    func value(_ metric: UsageMetric) -> Double? {
        let value = metric == .tokens ? tokens : cost
        return value.flatMap { $0.isFinite && $0 >= 0 ? $0 : nil }
    }

    /// The metric split by tool, without tools that have none.
    func values(_ metric: UsageMetric) -> [String: Double] {
        clients.compactMapValues { usage in
            (metric == .tokens ? usage.tokens : usage.cost).flatMap { $0.isFinite && $0 > 0 ? $0 : nil }
        }
    }
}

nonisolated extension [UsageBar] {
    /// Sparse history can end before the current calendar bucket.
    func average(_ metric: UsageMetric) -> Double? {
        let values = compactMap { $0.isOpen ? nil : $0.value(metric) }
        return values.count > 1 ? values.reduce(0, +) / Double(values.count) : nil
    }
}

/// The history shown under a period's total: enough calendar context to compare
/// it with, and the period itself marked.
nonisolated struct UsageBars: Equatable, Sendable {
    var bars: [UsageBar]
    var unit: Calendar.Component

    var title: LocalizedStringKey {
        if unit == .month { return "Last 12 months" }
        return bars.count == 30 ? "Last 30 days" : "Last 14 days"
    }

    func averageLabel(_ reading: String) -> LocalizedStringKey {
        unit == .month ? "Monthly avg \(reading)" : "Daily avg \(reading)"
    }

    var isEmpty: Bool { bars.allSatisfy { ($0.tokens ?? 0) == 0 } }

    /// `live` replaces the newest bucket, which history only reaches later.
    static func make(
        history: UsageHistory,
        period: UsagePeriodKey,
        live: UsagePeriod,
        now: Date = .now,
        timeZone: TimeZone = .autoupdatingCurrent
    ) -> UsageBars {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        if period == .allTime { return monthly(history: history, live: live, now: now, calendar: calendar) }

        let count = period.scope == .month ? 30 : 14
        let days = Dictionary((history.daily ?? []).compactMap { day in day.date.map { ($0, day) } }, uniquingKeysWith: { $1 })
        let window = period.window(now: now, zone: timeZone)
        let today = calendar.startOfDay(for: now)
        let bars = (0..<count).reversed().compactMap { offset -> UsageBar? in
            guard let start = calendar.date(byAdding: .day, value: -offset, to: today) else { return nil }
            let key = BillingDay.string(from: start, in: timeZone)
            let day = days[key]
            var bar = UsageBar(start: start, tokens: day?.tokens, cost: day?.cost, unpricedTokens: day?.unpricedTokens,
                               isOpen: offset == 0,
                               inPeriod: window.map { $0.start <= key && key <= $0.end } ?? false,
                               clients: day?.perClient ?? [:])
            if bar.isOpen { bar.apply(live) }
            return bar
        }
        return UsageBars(bars: bars, unit: .day)
    }

    private static func monthly(history: UsageHistory, live: UsagePeriod, now: Date, calendar: Calendar) -> UsageBars {
        let months = Dictionary((history.monthly ?? []).compactMap { month in month.month.map { ($0, month) } }, uniquingKeysWith: { $1 })
        let current = calendar.dateInterval(of: .month, for: now)?.start ?? now
        let bars = (0..<12).reversed().compactMap { offset -> UsageBar? in
            guard let start = calendar.date(byAdding: .month, value: -offset, to: current) else { return nil }
            let month = months[String(BillingDay.string(from: start, in: calendar.timeZone).prefix(7))]
            var bar = UsageBar(start: start, tokens: month?.tokens, cost: month?.cost, unpricedTokens: month?.unpricedTokens,
                               isOpen: offset == 0,
                               clients: month?.perClient?.mapValues { .init(tokens: $0.tokens, cost: $0.cost) } ?? [:])
            if bar.isOpen { bar.apply(live) }
            return bar
        }
        return UsageBars(bars: bars, unit: .month)
    }
}

nonisolated private extension UsageBar {
    mutating func apply(_ live: UsagePeriod) {
        guard let total = live.totalTokens else { return }
        tokens = total
        cost = live.costUsd
        unpricedTokens = live.unpricedTokens
        guard let tools = live.clients else { return }
        clients = tools.reduce(into: [:]) { $0[$1.key] = .init(tokens: $1.value, cost: live.clientCosts?[$1.key]) }
    }
}
