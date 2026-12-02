import Foundation

nonisolated enum UsagePeriodKey: String, CaseIterable, Identifiable, Sendable {
    case today
    case yesterday, week, last7, last30
    case month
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
        return (SharedSubscription.dayString(start, calendar: calendar),
                SharedSubscription.dayString(self == .yesterday ? start : today, calendar: calendar))
    }

    var id: Self { self }

    var shortLabel: String {
        switch self {
        case .today: "Day"
        case .yesterday: "Yesterday"
        case .week: "This week"
        case .last7: "Last 7 days"
        case .last30: "Last 30 days"
        case .month: "Month"
        case .allTime: "Total"
        }
    }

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
}
