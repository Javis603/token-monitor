import Foundation

nonisolated extension SessionListEntry {
    var client: String { group?.client ?? session?.client ?? "unknown" }

    /// One model readout for the whole entry, merging every member's usage.
    var modelEntries: [BreakdownEntry] {
        let sessions = isSessionGroup ? members.map(\.session) : session.map { [$0] } ?? reviews.map(\.value)
        var merged: [String: Double] = [:]
        for session in sessions {
            for entry in session.modelEntries { merged[entry.id, default: 0] += entry.value }
        }
        return BreakdownEntry.ranked(merged)
    }

    /// Tool, model and reasoning effort on one line.
    func identity(locale: Locale) -> String {
        [ClientPresentation.displayName(for: client),
         group == nil ? SessionUsage.modelSummary(latest: session?.latestModel, entries: modelEntries, locale: locale) : nil,
         session?.displayReasoningEffort]
            .compactMap { $0 }.joined(separator: " · ")
    }

    /// The group is live when any member is; waiting only when nothing runs.
    func activityState(at now: Date) -> SessionActivityState {
        guard isSessionGroup else { return session?.activityState(at: now) ?? .idle }
        let states = members.map { $0.session.activityState(at: now) }
        if states.contains(.running) { return .running }
        if states.contains(.waiting) { return .waiting }
        return session?.activityState(at: now) ?? .idle
    }

    func isRunning(at now: Date) -> Bool { activityState(at: now) == .running }
}

nonisolated extension SessionUsage {
    /// "14:02" today, "12/18" before that, as the desktop writes it.
    func activityTime(now: Date) -> String? {
        guard let date = lastActivity else { return nil }
        let time = Date.FormatStyle.dateTime.hour(.twoDigits(amPM: .omitted)).minute(.twoDigits)
            .locale(Locale(identifier: "en_US_POSIX"))
        return date.formatted(Calendar.current.isDate(date, inSameDayAs: now) ? time : time.month(.twoDigits).day(.twoDigits))
    }

    /// English in every language, as desktop's session rows are.
    var callCount: String? {
        guard let count = messageCount, count > 0 else { return nil }
        return MetricFormatter.exactTokens(Double(count)) + (count == 1 ? " call" : " calls")
    }

    var cacheHitReading: String? {
        cacheHitPercent.map { $0 > 0 && $0 < 1 ? "<1%" : MetricFormatter.percent($0) }
    }

    var outputSpeedReading: String? {
        guard measuredTokens != nil, let speed = outputTokensPerSecond, speed.rounded() > 0 else { return nil }
        return "\(MetricFormatter.tokens(speed.rounded())) tok/s"
    }

    /// Desktop's `activityParts` in sessionRows.js.
    func activitySummary(now: Date, locale: Locale) -> String {
        [isArchived ? String(localized: "Archived", locale: locale) : nil,
         isSubagent ? String(localized: "Subagent", locale: locale) : nil,
         activityTime(now: now), callCount, cacheHitReading, outputSpeedReading]
            .compactMap { $0 }.joined(separator: " · ")
    }
}

nonisolated extension UsagePeriod {
    /// The period has usage, but its session list was trimmed or never sent.
    func lacksSessionDetails(for period: UsagePeriodKey) -> Bool {
        (sessionDetailsOmitted ?? 0) > 0 || (period.isFixed && (totalTokens == nil || historyOnlyDetails == true))
    }
}
