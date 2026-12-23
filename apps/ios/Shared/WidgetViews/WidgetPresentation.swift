import SwiftUI

nonisolated enum WidgetPresentation {
    static let accent = Color(
        red: 115 / 255,
        green: 189 / 255,
        blue: 245 / 255
    )

    static func tokens(_ value: Double, locale: Locale = .autoupdatingCurrent) -> String {
        guard value.isFinite, value >= 0 else { return "—" }
        return value.formatted(.number.notation(.compactName).precision(.fractionLength(0...1)).locale(locale))
    }

    static func usageCost(_ value: Double, unpricedTokens: Double?, displayCode: String, locale: Locale,
                          compact: Bool = false) -> String {
        let amount = currencyFromUSD(value, displayCode: displayCode, locale: locale, compact: compact)
        guard (unpricedTokens ?? 0) > 0 else { return amount }
        return value > 0 ? amount + " + ?" : "—"
    }

    static func currencyFromUSD(_ value: Double, displayCode: String, locale: Locale = .autoupdatingCurrent,
                                compact: Bool = false) -> String {
        currency(value, sourceCode: "USD", displayCode: displayCode, locale: locale, compact: compact)
    }

    /// `compact` drops the cents from amounts of 100 or more, for the Dynamic Island.
    static func currency(_ value: Double, sourceCode: String, displayCode: String, locale: Locale = .autoupdatingCurrent,
                         compact: Bool = false) -> String {
        guard value.isFinite else { return "—" }
        let source = sourceCode.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        if source == "CREDITS" {
            return value.formatted(.number.precision(.fractionLength(2)).locale(locale))
        }
        let display = displayCode.uppercased()
        if let from = AppCurrency(rawValue: source), let to = AppCurrency(rawValue: display) {
            let converted = value / from.rateFromUSD * to.rateFromUSD
            let symbol = to.symbol
            let digits = to == .jpy || to == .krw || (compact && abs(converted) >= 100) ? 0 : 2
            return symbol + converted.formatted(
                .number.grouping(.automatic).precision(.fractionLength(digits)).locale(locale)
            )
        }
        return value.formatted(.currency(code: source).presentation(.isoCode).precision(.fractionLength(0...2)).locale(locale))
    }

    static func fraction(_ value: Double?, total: Double = 1) -> Double? {
        guard let value, value.isFinite, total.isFinite, total > 0 else { return nil }
        return min(1, max(0, value / total))
    }

    static func percent(_ value: Double, locale: Locale = .autoupdatingCurrent) -> String {
        guard let fraction = fraction(value, total: 100) else { return "—" }
        return fraction.formatted(.percent.precision(.fractionLength(0)).locale(locale))
    }

    static func remaining(_ value: Double, locale: Locale) -> String {
        let percentage = percent(value, locale: locale)
        let identifier = locale.identifier.lowercased()
        if identifier.hasPrefix("zh") {
            let traditional = identifier.contains("hant")
                || identifier.contains("tw")
                || identifier.contains("hk")
            return traditional
                ? "\(percentage) 剩餘"
                : "\(percentage) 剩余"
        }
        if identifier.hasPrefix("ja") { return "残り \(percentage)" }
        if identifier.hasPrefix("ko") { return "\(percentage) 남음" }
        return "\(percentage) left"
    }

    /// Quota rows keep the desktop app's English vocabulary even when the
    /// rest of the widget follows the app language.
    static let desktopQuotaLocale = Locale(identifier: "en")

    static func updateDescription(for date: Date, relativeTo referenceDate: Date = .now) -> String {
        let seconds = max(0, referenceDate.timeIntervalSince(date))
        if seconds < 60 { return "Updated just now" }
        let value: Int
        let unit: String
        if seconds < 3_600 {
            value = max(1, Int(seconds / 60))
            unit = "m"
        } else if seconds < 86_400 {
            value = max(1, Int(seconds / 3_600))
            unit = "h"
        } else {
            value = max(1, Int(seconds / 86_400))
            unit = "d"
        }
        return "Updated \(value)\(unit) ago"
    }

    /// Compact header age: `now`, `5m`, `3h`, `2d` — same bucketing as
    /// `updateDescription` without the sentence.
    static func compactAge(since date: Date, now: Date = .now) -> String {
        let seconds = max(0, now.timeIntervalSince(date))
        if seconds < 60 { return "now" }
        if seconds < 3_600 { return "\(max(1, Int(seconds / 60)))m" }
        if seconds < 86_400 { return "\(max(1, Int(seconds / 3_600)))h" }
        return "\(max(1, Int(seconds / 86_400)))d"
    }

    static func resetDescription(to date: Date, now: Date = .now) -> String {
        "Reset \(resetCountdown(to: date, now: now))"
    }

    static func resetCountdown(to date: Date, now: Date = .now) -> String {
        let seconds = date.timeIntervalSince(now)
        guard seconds > 0 else { return "Now" }
        let totalMinutes = Int((seconds / 60).rounded())
        let days = totalMinutes / 1_440
        let hours = (totalMinutes % 1_440) / 60
        let minutes = totalMinutes % 60
        if days > 0 { return "\(days)d \(hours)h" }
        if hours > 0 { return "\(hours)h \(minutes)m" }
        return minutes > 0 ? "\(minutes)m" : "<1m"
    }
}
