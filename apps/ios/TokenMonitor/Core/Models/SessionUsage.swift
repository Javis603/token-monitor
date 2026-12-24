import Foundation

/// A collector's live reading of one session: provider-observed state plus the
/// observation time. On the wire as `session.liveActivity` and in the period's
/// `sessionActivity` overlay; mirrors `src/shared/sessionLive.js`.
nonisolated struct LiveSessionActivity: Decodable, Sendable {
    let state: String?
    let observedAt: String?

    static let validStates: Set<String> = ["running", "waiting", "idle", "unknown"]

    var observedDate: Date? { Date.hubTimestamp(from: observedAt) }

    /// The 30-second lease from `liveActivityExpiryAt`: reject future
    /// observations and anything older than the lease; `unknown` never
    /// overrides the transcript reading.
    func expiryAt(now: Date) -> Date? {
        guard let state, Self.validStates.contains(state), state != "unknown",
              let observed = observedDate, observed <= now else { return nil }
        let expiry = observed.addingTimeInterval(30)
        return expiry > now ? expiry : nil
    }

    /// `canReplaceLiveActivity`: a valid, non-future observation that is at
    /// least as new as the previous one (or the previous one is itself
    /// future-dated and therefore untrusted).
    func canReplace(_ previous: LiveSessionActivity?, now: Date) -> Bool {
        guard let state, Self.validStates.contains(state),
              let incoming = observedDate, incoming <= now else { return false }
        guard let prior = previous?.observedDate else { return true }
        return prior > now || incoming >= prior
    }
}

/// The presentation states a session row can be in; mirrors
/// `sessionActivityState` in `src/shared/sessionLive.js`. `ended` means the
/// transcript reported the turn finished inside the activity window.
nonisolated enum SessionActivityState: Sendable {
    case running, waiting, ended, idle
}

/// Only the bounded, authenticated Hub summary is decoded. Transcripts stay on the collector.
nonisolated struct SessionUsage: Decodable, Sendable {
    let client: String?
    let sessionId: String?
    var title: String?
    var projectLabel: String?
    var totalTokens: Double?
    var costUsd: Double?
    var messageCount: Int?
    var outputTokens: Double?
    var timedOutputTokens: Double?
    var timedDurationMs: Double?
    let lastUsedAt: String?
    var startedAt: String?
    var models: [String: Double]?
    var contextTokens: Double?
    var contextWindow: Double?
    let turnEnded: Bool?
    var tokenDataUnavailable: Bool?
    var inputTokens: Double? = nil
    var cacheReadTokens: Double? = nil
    var cacheWriteTokens: Double? = nil
    var archived: Bool? = nil
    var deleted: Bool? = nil
    var sourceDeleted: Bool? = nil
    var sessionKind: String? = nil
    var promptCache: PromptCacheObservation? = nil
    var grokBotSession: Bool? = nil
    var parentSessionId: String? = nil
    var parentClient: String? = nil
    var nativeSessionId: String? = nil
    var t3ThreadId: String? = nil
    var waitingForInput: Bool? = nil
    var liveActivity: LiveSessionActivity? = nil
    var unpricedTokens: Double? = nil
    var reasoningEffort: String? = nil
    var latestModel: String? = nil

    /// Daily pages split one conversation across calendar days. Accumulate usage
    /// while retaining the freshest transcript metadata and context reading.
    func combiningUsage(with other: Self, now: Date) -> Self {
        let newer = (lastUsedAt ?? "") > (other.lastUsedAt ?? "") ? self : other
        let older = (lastUsedAt ?? "") > (other.lastUsedAt ?? "") ? other : self
        var row = newer
        func sum<T: AdditiveArithmetic>(_ a: T?, _ b: T?) -> T? {
            a == nil ? b : (a ?? .zero) + (b ?? .zero)
        }
        row.startedAt = [startedAt, other.startedAt].compactMap { $0 }.min()
        row.totalTokens = sum(totalTokens, other.totalTokens)
        row.costUsd = sum(costUsd, other.costUsd)
        row.messageCount = sum(messageCount, other.messageCount)
        row.inputTokens = sum(inputTokens, other.inputTokens)
        row.outputTokens = sum(outputTokens, other.outputTokens)
        row.cacheReadTokens = sum(cacheReadTokens, other.cacheReadTokens)
        row.cacheWriteTokens = sum(cacheWriteTokens, other.cacheWriteTokens)
        row.timedOutputTokens = sum(timedOutputTokens, other.timedOutputTokens)
        row.timedDurationMs = sum(timedDurationMs, other.timedDurationMs)
        row.unpricedTokens = sum(unpricedTokens, other.unpricedTokens)
        row.models = (models ?? [:]).merging(other.models ?? [:], uniquingKeysWith: +)
        row.title = newer.title ?? older.title
        row.projectLabel = newer.projectLabel ?? older.projectLabel
        if (newer.contextWindow ?? 0) == 0 {
            row.contextWindow = older.contextWindow
            row.contextTokens = older.contextTokens
        }
        if (row.totalTokens ?? 0) > 0 { row.tokenDataUnavailable = false }
        // Observations have their own clock: a session can start waiting without a transcript write.
        if let observation = older.liveActivity, observation.canReplace(newer.liveActivity, now: now) {
            row.liveActivity = observation
        }
        return row
    }

    /// Latest recorded main-session model, independent of usage share and liveness.
    static func modelSummary(latest: String?, entries: [BreakdownEntry], locale: Locale = .current) -> String? {
        if let latest, !latest.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let others = entries.filter { $0.id != latest }.count
            return latest + (others > 0 ? " +\(others)" : "")
        }
        switch entries.count {
        case 0: return nil
        case 1: return entries[0].id
        default: return String(localized: "\(entries.count) models", locale: locale)
        }
    }

    var modelSummary: String? { Self.modelSummary(latest: latestModel, entries: modelEntries) }

    /// Persistent provider setting, independent of the context/cache leases.
    /// Matches shared/sessionLive.normalizeReasoningEffort.
    var displayReasoningEffort: String? {
        guard client == "codex" || client == "claude", let reasoningEffort else { return nil }
        let value = reasoningEffort.trimmingCharacters(in: .whitespacesAndNewlines)
        guard value.lowercased() != "unknown",
              value.range(of: #"\A[a-zA-Z][a-zA-Z0-9_-]{0,31}\z"#, options: .regularExpression) != nil else { return nil }
        return value
    }

    func identityKey(fallback key: String) -> String {
        let id = sessionId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return !id.isEmpty ? id : (key.hasPrefix("cursor:") ? String(key.dropFirst(7)) : key)
    }

    func isGrokBot(key: String) -> Bool {
        guard client == "cursor" else { return false }
        if let grokBotSession { return grokBotSession }
        let id = identityKey(fallback: key)
        return (id.hasPrefix("sand-subagent-") && id.count > "sand-subagent-".count)
            || (models ?? [:]).contains { model, tokens in
                model.hasPrefix("grok-bot-") && model.count > "grok-bot-".count && tokens.isFinite && tokens > 0
            }
    }

    var isBackgroundReview: Bool { sessionKind?.trimmingCharacters(in: .whitespacesAndNewlines) == "background-review" }

    /// Clients whose collectors publish `sessionActivity` observations
    /// (`SESSION_ACTIVITY_CLIENTS` in shared/sessionActivityProviders.js).
    static let activityClients: Set<String> = ["claude", "codex", "antigravity"]
    var native: Bool? = nil
    /// The one device that reported the session; nil when several did.
    var sourceDeviceID: String? = nil
    var sourceDeviceName: String? = nil

    /// The live observation that currently applies, if any. The period's
    /// `sessionActivity` overlay is joined upstream by `UsagePeriod
    /// .sessionWithActivity`; here only the merged `liveActivity` is read.
    private func liveState(at now: Date) -> String? {
        guard Self.activityClients.contains(client ?? ""), !isArchived,
              liveActivity?.expiryAt(now: now) != nil else { return nil }
        return liveActivity?.state
    }

    /// Mirrors `sessionActivityState`: archived sessions are idle; a live
    /// provider observation inside its lease wins outright; otherwise the
    /// transcript decides — recent without a turn end is running (or waiting
    /// on a Codex question), a reported turn end is `ended`, and silence past
    /// the window is idle.
    func activityState(at now: Date) -> SessionActivityState {
        guard !isArchived else { return .idle }
        if let live = liveState(at: now) {
            switch live {
            case "running": return .running
            case "waiting": return .waiting
            case "idle": return .idle
            default: break
            }
        }
        if client == "antigravity" && native == true { return .idle }
        guard isRecent(at: now) else { return .idle }
        if turnEnded == true { return .ended }
        if isGrokBot(key: ""), turnEnded != false { return .idle }
        if client == "codex", waitingForInput == true { return .waiting }
        return .running
    }

    func isRunning(at now: Date) -> Bool { activityState(at: now) == .running }
    func isWaiting(at now: Date) -> Bool { activityState(at: now) == .waiting }

    /// A session with a verified `parentSessionId` that is not one of the
    /// fixed aggregates — mirrors the `subagent` predicate in sessionRows.js.
    /// `parentClient` defaults to the child's client, so a same-session or
    /// self-link never counts.
    var isSubagent: Bool { parentKey != nil }

    /// `session:<parentClient>:<parentSessionId>` — the key the parent row
    /// carries when it is visible in the same list, or nil for top-level
    /// sessions and for the aggregates that keep their own groups.
    var groupingSource: String? = nil
    var scopedParentKey: String? = nil

    var parentKey: String? {
        if let scopedParentKey { return scopedParentKey }
        let parentId = parentSessionId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !parentId.isEmpty, !isBackgroundReview else { return nil }
        let parent = parentClient?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedClient = (parent?.isEmpty == false ? parent! : client) ?? ""
        guard resolvedClient != client || parentId != (sessionId ?? "") else { return nil }
        return "session:\(resolvedClient):\(parentId)"
    }

    /// The conversation identity `sessionConversationIdentity` groups by:
    /// verified T3 thread, then the Codex native conversation UUID, then the
    /// accounting key itself.
    func conversationIdentity(key: String) -> String {
        let scope = groupingSource.map { "source:\($0.utf8.count):\($0):" } ?? ""
        if let t3 = t3ThreadId?.trimmingCharacters(in: .whitespacesAndNewlines), !t3.isEmpty {
            return scope + "t3:\(t3)"
        }
        if client == "codex",
           let native = nativeSessionId?.trimmingCharacters(in: .whitespacesAndNewlines), !native.isEmpty {
            return scope + "codex:\(native)"
        }
        return scope + "session:\(key)"
    }

    func cacheMinutesRemaining(at now: Date) -> Int? {
        // Ignore legacy Codex estimates from older Hubs, devices and archives.
        guard !isArchived, client == "claude", let promptCache,
              [300, 1800, 3600].contains(promptCache.ttlSeconds),
              let observed = Date.hubTimestamp(from: promptCache.observedAt), observed <= now else { return nil }
        let remaining = observed.addingTimeInterval(Double(promptCache.ttlSeconds)).timeIntervalSince(now)
        return remaining > 0 ? Int(ceil(remaining / 60)) : nil
    }

    var displayTitle: String? {
        guard let title else { return nil }
        let bounded = title.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        return bounded.isEmpty ? nil : String(bounded.prefix(160))
    }

    var lastActivity: Date? {
        Date.hubTimestamp(from: lastUsedAt) ?? Date.hubTimestamp(from: startedAt)
    }

    var measuredTokens: Double? {
        guard tokenDataUnavailable != true, let totalTokens,
              totalTokens.isFinite, totalTokens >= 0 else { return nil }
        return totalTokens
    }

    var outputTokensPerSecond: Double? {
        guard let timedOutputTokens, let timedDurationMs,
              timedOutputTokens.isFinite, timedDurationMs.isFinite,
              timedOutputTokens > 0, timedDurationMs > 0 else { return nil }
        let measuredOutput = outputTokens.flatMap { $0.isFinite && $0 >= 0 ? $0 : nil }
        let speed = min(timedOutputTokens, measuredOutput ?? timedOutputTokens) / (timedDurationMs / 1_000)
        return speed.isFinite && speed > 0 ? speed : nil
    }

    var modelEntries: [BreakdownEntry] {
        BreakdownEntry.ranked(models ?? [:])
    }

    var cacheHitPercent: Double? {
        guard measuredTokens != nil,
              let inputTokens, inputTokens.isFinite, inputTokens >= 0,
              let cacheReadTokens, cacheReadTokens.isFinite, cacheReadTokens >= 0,
              let cacheWriteTokens, cacheWriteTokens.isFinite, cacheWriteTokens >= 0,
              cacheReadTokens > 0 || cacheWriteTokens > 0 else { return nil }
        let input = inputTokens + cacheReadTokens + cacheWriteTokens
        guard input.isFinite, input > 0 else { return nil }
        return cacheReadTokens / input * 100
    }

    var isArchived: Bool { archived == true || deleted == true || sourceDeleted == true }

    func isRecent(at now: Date) -> Bool {
        guard !isArchived, let last = Date.hubTimestamp(from: lastUsedAt) else { return false }
        let age = now.timeIntervalSince(last)
        return age >= 0 && age <= 600
    }

    func contextUsedPercent(at now: Date) -> Double? {
        guard isRecent(at: now), let contextTokens, let contextWindow,
              contextTokens.isFinite, contextWindow.isFinite,
              contextTokens > 0, contextWindow > 0 else { return nil }
        let left = max(0, ((contextWindow - contextTokens) / contextWindow * 100).rounded())
        return 100 - left
    }

    func matches(_ query: String) -> Bool {
        let query = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !query.isEmpty else { return true }
        return ([displayTitle, client, sessionId, projectLabel, latestModel] + modelEntries.map { Optional($0.id) })
            .compactMap { $0 }
            .contains { $0.localizedStandardContains(query) }
    }
}
