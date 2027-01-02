import Foundation

/// Sessions last active on one calendar day, newest day first.
nonisolated struct SessionDay: Identifiable, Sendable {
    /// Nil when no session in the group reports its activity.
    let start: Date?
    var entries: [SessionListEntry]

    var id: Date { start ?? .distantPast }

    /// Expects entries ordered by latest activity, and keeps that order.
    static func grouped(_ entries: [SessionListEntry], calendar: Calendar = .autoupdatingCurrent) -> [SessionDay] {
        var days: [SessionDay] = []
        for entry in entries {
            let start = entry.lastActivity == .distantPast ? nil : calendar.startOfDay(for: entry.lastActivity)
            if let last = days.indices.last, days[last].start == start {
                days[last].entries.append(entry)
            } else {
                days.append(SessionDay(start: start, entries: [entry]))
            }
        }
        return days
    }
}
