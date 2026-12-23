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

    /// Segments share their row with the metric picker.
    var shortLabel: LocalizedStringKey {
        switch self {
        case .days30: "30D"
        case .days90: "90D"
        case .year: "1Y"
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

    /// The range's buckets, oldest first. Missing days stay missing.
    func bars(in history: UsageHistory, now: Date = .now) -> [UsageBar] {
        let window = dateWindow(endingAt: now)
        let days = (history.daily ?? []).filter { $0.localDateValue.map(window.contains) ?? false }
        let buckets = unit == .day ? days : UsageHistory.weeklyBuckets(days)
        return buckets.compactMap { day in
            day.localDateValue.map { UsageBar(start: $0, tokens: day.tokens, cost: day.cost, unpricedTokens: day.unpricedTokens,
                                                           clients: day.perClient ?? [:]) }
        }.sorted { $0.start < $1.start }
    }
}
