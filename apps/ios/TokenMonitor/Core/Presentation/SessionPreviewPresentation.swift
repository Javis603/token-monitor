import Foundation

/// The Overview's pick of the session list. Conversation groups take one row;
/// the fixed aggregates (background reviews, Grok Bot) stay on the Sessions tab.
nonisolated struct SessionPreviewPresentation {
    /// Running first, then most recent. Active work is never cut by `limit`.
    let rows: [SessionListEntry]
    /// Running entries in the whole list; a group counts once.
    let running: Int

    static func make(_ entries: [SessionListEntry], now: Date, limit: Int = 3) -> Self {
        let cap = max(1, min(50, limit))
        var running: [SessionListEntry] = []
        var others: [(entry: SessionListEntry, waiting: Bool)] = []
        // Input is already newest first with token, cost and ID tie breakers.
        // Partition once, retaining every waiting session beyond the cap.
        for entry in entries where entry.group == nil {
            let state = entry.activityState(at: now)
            if state == .running {
                running.append(entry)
            } else if others.count < cap || state == .waiting {
                others.append((entry, state == .waiting))
            }
        }
        var rows = running
        for item in others where rows.count < cap || item.waiting {
            rows.append(item.entry)
        }
        return Self(rows: rows, running: running.count)
    }

    static func ranked(_ entries: [SessionListEntry], now: Date) -> Self {
        var running: [SessionListEntry] = []
        var remaining: [SessionListEntry] = []
        for entry in entries where entry.group == nil {
            if entry.isRunning(at: now) { running.append(entry) }
            else { remaining.append(entry) }
        }
        return Self(rows: running + remaining, running: running.count)
    }
}
