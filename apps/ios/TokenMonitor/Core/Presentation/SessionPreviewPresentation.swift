import Foundation

/// The Overview's pick of the session list. Conversation groups take one row;
/// the fixed aggregates (background reviews, Grok Bot) stay on the Sessions tab.
nonisolated struct SessionPreviewPresentation {
    /// Running first, then most recent. Active work is never cut by `limit`.
    let rows: [SessionListEntry]
    /// Running entries in the whole list; a group counts once.
    let running: Int

    static func make(_ entries: [SessionListEntry], now: Date, limit: Int = 3) -> Self {
        let sorted = ranked(entries, now: now)
        let rows = sorted.enumerated().compactMap { index, entry -> SessionListEntry? in
            if index < max(1, min(50, limit)) { return entry }
            return switch entry.activityState(at: now) {
            case .running, .waiting: entry
            case .ended, .idle: nil
            }
        }
        return Self(rows: rows, running: sorted.count { $0.isRunning(at: now) })
    }

    static func ranked(_ entries: [SessionListEntry], now: Date) -> [SessionListEntry] {
        entries.filter { $0.group == nil }.sorted { precedes($0, $1, now: now) }
    }

    private static func precedes(_ lhs: SessionListEntry, _ rhs: SessionListEntry, now: Date) -> Bool {
        if lhs.isRunning(at: now) != rhs.isRunning(at: now) {
            return lhs.isRunning(at: now)
        }
        if lhs.lastActivity != rhs.lastActivity { return lhs.lastActivity > rhs.lastActivity }
        let a = lhs.tokens ?? 0, b = rhs.tokens ?? 0
        if a != b { return a > b }
        let c = lhs.cost ?? 0, d = rhs.cost ?? 0
        return c == d ? lhs.id < rhs.id : c > d
    }
}
