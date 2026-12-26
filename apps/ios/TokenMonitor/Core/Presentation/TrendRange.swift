import SwiftUI

nonisolated enum TrendRange: String, CaseIterable, Identifiable, Sendable {
    case days30, days90, year

    var id: Self { self }

    var dayCount: Int {
        switch self {
        case .days30: 30
        case .days90: 90
        case .year: 365
        }
    }

    /// The long ranges chart weeks; a day would be thinner than a point.
    var unit: Calendar.Component { self == .days30 ? .day : .weekOfYear }

    var label: LocalizedStringKey {
        switch self {
        case .days30: "30 days"
        case .days90: "90 days"
        case .year: "1 year"
        }
    }

    var totalCaption: LocalizedStringKey {
        switch self {
        case .days30: "30-day total"
        case .days90: "90-day total"
        case .year: "1-year total"
        }
    }

    func averageLabel(_ reading: String) -> LocalizedStringKey {
        unit == .day ? "Daily avg \(reading)" : "Weekly avg \(reading)"
    }

    func dateWindow(endingAt date: Date, calendar: Calendar = .current) -> ClosedRange<Date> {
        let end = calendar.startOfDay(for: date)
        let start = calendar.date(byAdding: .day, value: 1 - dayCount, to: end) ?? end
        return start...end
    }

    /// The chart and its daily breakdown use the same local calendar window.
    func days(in history: UsageHistory, now: Date = .now) -> [HistoryDay] {
        let window = dateWindow(endingAt: now, calendar: Calendar(identifier: .gregorian))
        return (history.daily ?? []).filter { $0.localDateValue.map(window.contains) ?? false }
    }

    /// The range's buckets, oldest first. Missing days stay missing.
    func bars(in history: UsageHistory, now: Date = .now) -> [UsageBar] {
        let calendar = Calendar(identifier: .gregorian)
        let currentStart = calendar.dateInterval(of: unit, for: now)?.start
        let days = days(in: history, now: now)
        let buckets = unit == .day ? days : UsageHistory.weeklyBuckets(days)
        return buckets.compactMap { day -> UsageBar? in
            guard let start = day.localDateValue else { return nil }
            return UsageBar(start: start, tokens: day.tokens, cost: day.cost, unpricedTokens: day.unpricedTokens,
                            isOpen: start == currentStart, clients: day.perClient ?? [:])
        }.sorted { $0.start < $1.start }
    }
}
