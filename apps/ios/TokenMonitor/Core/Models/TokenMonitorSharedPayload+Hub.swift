import Foundation

nonisolated extension TokenMonitorSharedPayload.Snapshot {
    static func make(
        stats: HubStats,
        history: UsageHistory,
        now: Date = .now,
        limitProviderOrder: [String] = [],
        hiddenLimitProviders: Set<String> = [],
        showSessionNames: Bool = false
    ) -> TokenMonitorSharedPayload.Snapshot {
        let orderedLimits = LimitProviderOrder.ordered(
            stats.limits?.providers ?? [],
            order: limitProviderOrder,
            hidden: hiddenLimitProviders
        )
        let sourceDate = stats.sourceUpdatedAt(now: now)
        // Aggregate periods belong to the Hub frame's day, not the last device
        // observation. The Hub can expire today to zero without another ingest.
        let reportDate = Date.hubTimestamp(from: stats.updatedAt).flatMap { $0 <= now ? $0 : nil }
        let incomplete = ["today", "month"].contains { (stats.sessionDetailsOmitted?[$0] ?? 0) > 0 }
        var activity = agents(from: stats, now: now, showSessionNames: showSessionNames)
        activity.incomplete = incomplete ? true : nil
        return TokenMonitorSharedPayload.Snapshot(
            updatedAt: sourceDate ?? .distantPast,
            today: usage(from: stats.period(.today)),
            month: usage(from: stats.period(.month)),
            allTime: usage(from: stats.period(.allTime)),
            limits: limits(from: orderedLimits, now: now),
            activity: (history.daily ?? []).compactMap { day in
                guard let date = day.date else {
                    return nil
                }
                return TokenMonitorSharedPayload.Day(
                    date: date,
                    tokens: day.tokens ?? .nan,
                    cost: day.cost ?? .nan
                )
            },
            todayDate: reportDate.map { WidgetActivityModel.dayKey(for: $0) } ?? "",
            sourceStale: stats.allSourcesStale == true || sourceDate.map { now.timeIntervalSince($0) >= 900 } != false,
            agents: activity
        )
    }

    /// Match the macOS Notch: merge accounting periods, apply live overlays,
    /// then count conversation groups rather than their individual records.
    private static func agents(
        from stats: HubStats,
        now: Date,
        showSessionNames: Bool
    ) -> ActivityState.Agents {
        var sessions: [String: SessionUsage] = [:]
        for key in [UsagePeriodKey.month, .today] {
            let period = stats.period(key)
            for (id, session) in period.sessions ?? [:] {
                if let previous = sessions[id], !previous.isArchived || session.isArchived { continue }
                guard !session.isBackgroundReview, session.lastActivity != nil else { continue }
                sessions[id] = session
            }
        }
        // Accounting prefers Month, while activity may arrive on either period,
        // including an overlay on a Today frame without a matching inline row.
        for (id, var selected) in sessions where !selected.isArchived && SessionUsage.activityClients.contains(selected.client ?? "") {
            for key in [UsagePeriodKey.month, .today] {
                let period = stats.period(key)
                let row = period.sessions?[id]
                if row?.isArchived == true { continue }
                if let observation = row?.liveActivity, observation.canReplace(selected.liveActivity, now: now) {
                    selected.liveActivity = observation
                }
                selected = period.sessionWithActivity(id, selected, now: now)
            }
            sessions[id] = selected
        }
        let botIDs = SessionListEntry.grokBotIDs(stats.periods ?? [:], authoritative: stats.grokBotSessionIds)
        let entries = SessionListEntry.rows(sessions, grokBotIDs: botIDs, includeZeroUsage: true, now: now)
        // One row per conversation. A running member wins within a group,
        // but conversations that need attention come first in the list.
        var running = 0, waiting = 0
        var runningRows: [ActivityState.Row] = [], waitingRows: [ActivityState.Row] = []
        var runningClients: [String] = [], waitingClients: [String] = []
        for entry in entries.sorted(by: { $0.lastActivity == $1.lastActivity ? $0.id < $1.id : $0.lastActivity > $1.lastActivity }) {
            let members: [SessionUsage]
            if !entry.members.isEmpty {
                members = entry.members.map(\.session)
            } else if let session = entry.session {
                members = [session]
            } else {
                members = entry.reviews.map { pair in
                    var session = pair.value
                    if entry.group == .grokBot { session.grokBotSession = true }
                    return session
                }
            }
            let working = members.filter { $0.isRunning(at: now) }
            let needsInput = working.isEmpty
            let active = needsInput ? members.filter { $0.isWaiting(at: now) } : working
            guard let first = active.first else { continue }
            let clients = active.compactMap { activityLabel($0.client?.lowercased(), bytes: 64) }
            let row = ActivityState.Row(
                client: clients.first ?? "unknown", waiting: needsInput,
                title: showSessionNames ? activityLabel(entry.session?.displayTitle ?? first.displayTitle, bytes: 96) : nil,
                project: showSessionNames ? activityLabel(entry.session?.projectLabel ?? first.projectLabel, bytes: 48) : nil
            )
            if needsInput {
                waiting += 1
                waitingClients += clients
                if waitingRows.count < 5 { waitingRows.append(row) }
            } else {
                running += 1
                runningClients += clients
                if runningRows.count < 5 { runningRows.append(row) }
            }
        }
        var clients: [String] = []
        for client in waitingClients + runningClients where !clients.contains(client) {
            clients.append(client)
            if clients.count == 3 { break }
        }
        let rows = Array((waitingRows + runningRows).prefix(5))
        return .init(running: running, clients: clients, waiting: waiting == 0 ? nil : waiting,
                     rows: rows.isEmpty ? nil : rows)
    }

    private static func activityLabel(_ value: String?, bytes: Int) -> String? {
        guard let value, !value.contains("/"), !value.contains("\\") else { return nil }
        let text = value.split(whereSeparator: \.isWhitespace).joined(separator: " ")
            .components(separatedBy: .controlCharacters).joined()
        var label = ""
        for character in text {
            guard label.utf8.count + character.utf8.count <= bytes else { break }
            label.append(character)
        }
        return label.isEmpty ? nil : label
    }

    private static func usage(
        from period: UsagePeriod
    ) -> TokenMonitorSharedPayload.Usage {
        TokenMonitorSharedPayload.Usage(
            tokens: period.totalTokens ?? .nan,
            cost: period.costUsd ?? .nan,
            cacheReadTokens: period.cacheReadTokens ?? .nan,
            outputTokens: period.outputTokens ?? .nan,
            tools: period.clientEntries.prefix(5).map {
                TokenMonitorSharedPayload.Breakdown(id: $0.id, value: $0.value)
            },
            models: period.modelEntries.prefix(5).map {
                TokenMonitorSharedPayload.Breakdown(id: $0.id, value: $0.value)
            },
            tokensKnown: period.totalTokens != nil,
            unpricedTokens: period.unpricedTokens,
            costKnown: period.costUsd != nil,
            tokenComponentsKnown: period.capabilities?.tokenComponents,
            throughputKnown: period.capabilities?.throughput,
            unclassifiedTokens: period.unclassifiedTokens,
            outputTokensPerSecond: period.averageOutputTokensPerSecond
        )
    }

    private static func limits(
        from providers: [LimitProvider],
        now: Date
    ) -> [TokenMonitorSharedPayload.Limit] {
        providers.enumerated().compactMap { index, provider in
            guard let providerID = provider.provider?.lowercased(),
                  !providerID.isEmpty else {
                return nil
            }
            // Widgets use canonical quota lanes only. Promotional windows
            // marked `additional` stay in the Hub payload.
            let windows = provider.displayWindows
                .filter { $0.additional != true }
                .prefix(4)
                .enumerated()
                .map { windowIndex, window in
                    let amount: Double? = switch window.metric {
                    case "credits": window.remaining ?? provider.balance?.amount
                    case "spend": window.used
                    default: nil
                    }
                    return TokenMonitorSharedPayload.LimitWindow(
                        id: "\(window.kind ?? "quota")-\(windowIndex)",
                        label: window.displayLabel(providerID: provider.provider),
                        remainingPercent: provider.remainingPercent(for: window),
                        amount: amount,
                        currency: window.currency ?? provider.balance?.currency,
                        resetAt: Date.hubTimestamp(from: window.resetsAt),
                        windowMinutes: window.windowMinutes.flatMap { $0 > 0 ? $0 : nil },
                        kind: window.kind?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                    )
                }
            return TokenMonitorSharedPayload.Limit(
                id: "\(providerID)-\(index)",
                providerID: providerID,
                planLabel: provider.secondaryTitle,
                status: provider.status,
                updatedAt: Date.hubTimestamp(from: provider.updatedAt).flatMap { $0 <= now ? $0 : nil },
                windows: windows,
                sourceStale: provider.stale,
                accountKey: provider.accountKey?.trimmingCharacters(in: .whitespacesAndNewlines),
                region: providerID == "alibaba" ? (provider.region ?? "cn") : nil,
                maskedAccountLabel: provider.presentationLabel ?? provider.accountEmail.flatMap { email in
                    // Reject malformed email-like identity rather than leaking
                    // an unmasked value from maskEmailAddress's fallback.
                    let value = email.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard let at = value.lastIndex(of: "@"), at > value.startIndex,
                          value.index(after: at) < value.endIndex else { return nil }
                    return AccountIdentity.maskEmailAddress(value)
                }
            )
        }
    }
}
