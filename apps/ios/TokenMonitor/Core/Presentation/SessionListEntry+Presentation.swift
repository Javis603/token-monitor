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
    func identity(locale: Locale, includeClient: Bool = true) -> String {
        [includeClient ? ClientPresentation.displayName(for: client) : nil,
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

    /// Only standalone rows use the project as a fallback. Group and detail headings
    /// still identify the conversation itself.
    var listProject: String? {
        guard !isSessionGroup, session?.displayTitle == nil,
              let project = session?.projectLabel?.trimmingCharacters(in: .whitespacesAndNewlines),
              !project.isEmpty else { return nil }
        return project
    }

    /// Desktop uses the local 24-hour clock and adds the date outside today.
    func activityTime(now: Date) -> String? {
        let date = lastActivity
        guard date != .distantPast else { return nil }
        let calendar = Calendar.current
        let parts = calendar.dateComponents([.month, .day, .hour, .minute], from: date)
        guard let hour = parts.hour, let minute = parts.minute else { return nil }
        let time = String(format: "%02d:%02d", hour, minute)
        guard !calendar.isDate(date, inSameDayAs: now), let month = parts.month, let day = parts.day else { return time }
        return String(format: "%02d/%02d ", month, day) + time
    }

    func activitySummary(now: Date, locale: Locale) -> String {
        let metrics = SessionMetrics(self)
        let archived = isSessionGroup ? members.allSatisfy { $0.session.isArchived } : session?.isArchived == true
        return [archived ? String(localized: "Archived", locale: locale) : nil,
                session?.isSubagent == true && !isSessionGroup ? String(localized: "Subagent", locale: locale) : nil,
                activityTime(now: now), metrics.callCount, metrics.cacheHitReading, metrics.outputSpeedReading]
            .compactMap { $0 }.joined(separator: " · ")
    }
}

/// Sum accounting members before dividing. Context and prompt cache stay with the main run.
nonisolated struct SessionMetrics {
    let calls: Int
    let cacheHitPercent: Double?
    let speed: Double?

    init(_ entry: SessionListEntry) {
        guard entry.isSessionGroup else {
            calls = entry.session?.messageCount ?? 0
            cacheHitPercent = entry.session?.cacheHitPercent
            speed = entry.session?.measuredTokens == nil ? nil : entry.session?.outputTokensPerSecond
            return
        }
        var count = 0
        var input = 0.0, read = 0.0, write = 0.0
        var output = 0.0, duration = 0.0
        for member in entry.members {
            let row = member.session
            count += max(0, row.messageCount ?? 0)
            guard row.measuredTokens != nil else { continue }
            if let i = row.inputTokens, let r = row.cacheReadTokens, let w = row.cacheWriteTokens,
               i >= 0, r >= 0, w >= 0 {
                input += i
                read += r
                write += w
            }
            if let ms = row.timedDurationMs, ms > 0 {
                duration += ms
                output += min(max(0, row.timedOutputTokens ?? 0), max(0, row.outputTokens ?? 0))
            }
        }
        calls = count
        cacheHitPercent = read + write > 0 ? read / (input + read + write) * 100 : nil
        speed = duration > 0 && output > 0 ? output / (duration / 1_000) : nil
    }

    var callCount: String? {
        guard calls > 0 else { return nil }
        return MetricFormatter.exactTokens(Double(calls)) + (calls == 1 ? " call" : " calls")
    }

    var cacheHitReading: String? {
        cacheHitPercent.map { $0 > 0 && $0 < 1 ? "<1%" : MetricFormatter.percent($0) }
    }

    var outputSpeedReading: String? {
        guard let speed, speed.isFinite, speed.rounded() > 0 else { return nil }
        return "\(MetricFormatter.tokens(speed.rounded())) tok/s"
    }
}

nonisolated extension UsagePeriod {
    /// The period has usage, but its session list was trimmed or never sent.
    func lacksSessionDetails(for period: UsagePeriodKey) -> Bool {
        (sessionDetailsOmitted ?? 0) > 0 || (period.isFixed && (totalTokens == nil || historyOnlyDetails == true))
    }
}
