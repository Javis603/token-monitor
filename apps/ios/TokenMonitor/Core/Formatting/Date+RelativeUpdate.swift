import Foundation

nonisolated extension Date {
    /// Age of a quota reading, in the desktop's English: "Updated 5m ago", or
    /// "Stale · 5m ago" once the source report is stale.
    func quotaFreshness(stale: Bool, now: Date) -> String {
        (stale ? "Stale · " : "Updated ") + ageText(relativeTo: now, locale: Locale(identifier: "en"))
    }

    func ageText(relativeTo referenceDate: Date, locale: Locale) -> String {
        let seconds = max(0, referenceDate.timeIntervalSince(self))
        let identifier = locale.identifier.lowercased()
        if identifier.hasPrefix("zh") {
            let traditional = identifier.contains("hant")
                || identifier.contains("tw")
                || identifier.contains("hk")
            if seconds < 45 { return traditional ? "剛剛" : "刚刚" }
            let (value, unit) = ageValue(seconds: seconds)
            let localizedUnit: String = switch unit {
            case "m": traditional ? "分鐘" : "分钟"
            case "h": traditional ? "小時" : "小时"
            default: "天"
            }
            return "\(value) \(localizedUnit)前"
        }
        if identifier.hasPrefix("ja") {
            if seconds < 45 { return "たった今" }
            let (value, unit) = ageValue(seconds: seconds)
            return "\(value)\(unit == "m" ? "分" : unit == "h" ? "時間" : "日")前"
        }
        if identifier.hasPrefix("ko") {
            if seconds < 45 { return "방금" }
            let (value, unit) = ageValue(seconds: seconds)
            return "\(value)\(unit == "m" ? "분" : unit == "h" ? "시간" : "일") 전"
        }
        if seconds < 45 { return "just now" }
        let (value, unit) = ageValue(seconds: seconds)
        return "\(value)\(unit) ago"
    }

    private func ageValue(seconds: Double) -> (Int, String) {
        let minutes = Int((seconds / 60).rounded())
        if minutes < 60 { return (minutes, "m") }
        let hours = Int((Double(minutes) / 60).rounded())
        if hours < 24 { return (hours, "h") }
        return (Int((Double(hours) / 24).rounded()), "d")
    }
}
