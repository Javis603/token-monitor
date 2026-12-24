import SwiftUI

nonisolated enum UsagePeriodKey: String, CaseIterable, Identifiable, Sendable {
    case today
    case yesterday, week, last7, month, last30
    case allTime

    var isFixed: Bool { [.yesterday, .week, .last7, .last30].contains(self) }

    func window(now: Date, zone: TimeZone) -> (start: String, end: String)? {
        guard self != .allTime else { return nil }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = zone
        let today = calendar.startOfDay(for: now)
        let days = switch self {
        case .today: 0
        case .month: calendar.component(.day, from: today) - 1
        case .yesterday: 1
        case .week: (calendar.component(.weekday, from: today) + 5) % 7
        case .last7: 6
        default: 29
        }
        guard let start = calendar.date(byAdding: .day, value: -days, to: today) else { return nil }
        return (BillingDay.string(from: start, in: calendar.timeZone),
                BillingDay.string(from: self == .yesterday ? start : today, in: calendar.timeZone))
    }

    /// "Dec 24", or "Dec 21 – 24" for a range. All time has no fixed dates.
    func dateLabel(now: Date, zone: TimeZone = .autoupdatingCurrent, locale: Locale) -> String? {
        guard let window = window(now: now, zone: zone),
              let start = Date.hubDay(from: window.start),
              let end = Date.hubDay(from: window.end) else { return nil }
        if start == end {
            var style = Date.FormatStyle.dateTime.weekday(.abbreviated).month(.abbreviated).day().locale(locale)
            style.timeZone = .gmt
            return start.formatted(style)
        }
        var style = Date.IntervalFormatStyle.interval.month(.abbreviated).day().locale(locale)
        style.timeZone = .gmt
        return (start..<end).formatted(style)
    }

    var id: Self { self }

    /// Desktop's short labels, for the period control.
    var shortTitle: LocalizedStringKey {
        switch self {
        case .today: "Day"
        case .yesterday: "Yday"
        case .week: "Week"
        case .last7: "7D"
        case .last30: "30D"
        case .month: "Month"
        case .allTime: "Total"
        }
    }

    var title: LocalizedStringKey {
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
}
