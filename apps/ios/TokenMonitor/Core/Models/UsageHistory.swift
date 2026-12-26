import Foundation

nonisolated struct UsageHistory: Decodable, Sendable {
    let daily: [HistoryDay]?
    let monthly: [HistoryMonth]?
    let summary: HistorySummary?

    var dailyTotals: [HistoryDay]? = nil

    static let empty = UsageHistory(daily: [], monthly: [], summary: nil)

    /// Aggregate calendar buckets without dropping optional price uncertainty.
    static func weeklyBuckets(_ days: [HistoryDay], timeZone: TimeZone = .autoupdatingCurrent) -> [HistoryDay] {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        let formatter = DateFormatter()
        formatter.calendar = calendar
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = timeZone
        formatter.dateFormat = "yyyy-MM-dd"
        let grouped = Dictionary(grouping: days) { day in
            Date.hubDay(from: day.date, timeZone: timeZone)
                .flatMap { calendar.dateInterval(of: .weekOfYear, for: $0)?.start } ?? .distantPast
        }
        return grouped.compactMap { start, days in
            guard start != .distantPast else { return nil }
            let prices = days.compactMap(\.unpricedTokens)
            return HistoryDay(date: formatter.string(from: start),
                tokens: days.allSatisfy { $0.tokens == nil } ? nil : days.compactMap(\.tokens).reduce(0, +),
                cost: days.allSatisfy { $0.cost == nil } ? nil : days.compactMap(\.cost).reduce(0, +),
                messages: nil, activeTimeMs: nil,
                unpricedTokens: prices.isEmpty ? nil : prices.reduce(0, +),
                perClient: mergedClients(days))
        }.sorted { ($0.date ?? "") < ($1.date ?? "") }
    }

    private static func mergedClients(_ days: [HistoryDay]) -> [String: HistoryDay.Attribution]? {
        guard days.contains(where: { $0.perClient != nil }) else { return nil }
        return days.reduce(into: [:]) { merged, day in
            for (client, usage) in day.perClient ?? [:] {
                var total = merged[client] ?? .init()
                if let tokens = usage.tokens { total.tokens = (total.tokens ?? 0) + tokens }
                if let cost = usage.cost { total.cost = (total.cost ?? 0) + cost }
                if let unpriced = usage.unpricedTokens { total.unpricedTokens = (total.unpricedTokens ?? 0) + unpriced }
                merged[client] = total
            }
        }
    }

    /// Messages sent and time spent in a period. History owns both; session
    /// calls may be bounded or omitted.
    struct Activity: Equatable, Sendable {
        var messages: Double?
        var activeTimeMs: Double?
    }

    /// Sums the period's days, as desktop's dashboard does. A value any day
    /// lacks is unknown, and so is a period missing today's row while
    /// `usedToday` says there is something to count.
    func activity(
        for period: UsagePeriodKey,
        usedToday: Bool = false,
        now: Date = .now,
        timeZone: TimeZone = .autoupdatingCurrent
    ) -> Activity {
        guard let window = period.window(now: now, zone: timeZone) else {
            return Activity(messages: Self.total([summary?.messages]), activeTimeMs: Self.total([summary?.activeTimeMs]))
        }
        let days = (daily ?? []).filter { day in day.date.map { $0 >= window.start && $0 <= window.end } ?? false }
        var activity = Activity(messages: Self.total(days.map(\.messages)), activeTimeMs: Self.total(days.map(\.activeTimeMs)))
        if period == .month {
            // The preview's days carry no messages, but its months may.
            let month = monthly?.first { $0.month == String(window.start.prefix(7)) }
            activity.messages = month?.messageCount ?? activity.messages
        }
        let today = UsagePeriodKey.today.window(now: now, zone: timeZone)?.start
        if usedToday, window.end == today, !days.contains(where: { $0.date == today }) { return Activity() }
        return activity
    }

    private static func total(_ values: [Double?]) -> Double? {
        let known = values.compactMap { $0 }.filter { $0.isFinite && $0 >= 0 }
        return known.isEmpty || known.count != values.count ? nil : known.reduce(0, +)
    }
}
