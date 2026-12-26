import Foundation

/// `YYYY-MM-DD` calendar days as the Hub stores them. They compare correctly as
/// strings and never carry a time zone, so all arithmetic stays in UTC.
nonisolated enum BillingDay {
    private static let calendar: Calendar = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        return calendar
    }()

    static func valid(_ day: String?) -> String? {
        guard let day, let date = Date.hubDay(from: day), string(from: date, in: calendar.timeZone) == day else { return nil }
        return day
    }

    /// The Gregorian day at `date` in the reader's zone. A Buddhist or Japanese
    /// system calendar must never change the wire year.
    static func string(from date: Date, in timeZone: TimeZone = .current) -> String {
        var gregorian = Calendar(identifier: .gregorian)
        gregorian.timeZone = timeZone
        let parts = gregorian.dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0)
    }

    /// "Jan 3, 2027" for the reader; anything unreadable is shown as sent.
    static func label(_ day: String, locale: Locale) -> String {
        guard let date = Date.hubDay(from: day) else { return day }
        var style = Date.FormatStyle.dateTime.year().month(.abbreviated).day().locale(locale)
        style.timeZone = calendar.timeZone
        return date.formatted(style)
    }

    /// Adds months while keeping the anchor's day, clamped to short months.
    static func adding(months: Int, to anchor: String) -> String? {
        guard let anchor = valid(anchor), let date = Date.hubDay(from: anchor) else { return nil }
        let parts = calendar.dateComponents([.year, .month, .day], from: date)
        guard let first = calendar.date(from: DateComponents(year: parts.year, month: parts.month, day: 1)),
              let month = calendar.date(byAdding: .month, value: months, to: first),
              let days = calendar.range(of: .day, in: .month, for: month),
              let result = calendar.date(byAdding: .day, value: min(parts.day ?? 1, days.count) - 1, to: month) else { return nil }
        return string(from: result, in: calendar.timeZone)
    }

    static func days(from start: String, to end: String) -> Int? {
        guard let start = Date.hubDay(from: start), let end = Date.hubDay(from: end) else { return nil }
        return calendar.dateComponents([.day], from: start, to: end).day
    }
}
