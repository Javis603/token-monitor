import Foundation
import Testing
@testable import TokenMonitor

struct SessionUsageTests {
    @Test func conversationUsesLatestMainModelRatherThanNewerSubagent() throws {
        func session(_ json: String) throws -> SessionUsage {
            try JSONDecoder().decode(SessionUsage.self, from: Data(json.utf8))
        }
        let sessions = [
            "codex:old": try session(#"{"client":"codex","sessionId":"old","t3ThreadId":"thread","latestModel":"older","totalTokens":90,"lastUsedAt":"2026-11-09T10:00:00Z"}"#),
            "codex:main": try session(#"{"client":"codex","sessionId":"main","t3ThreadId":"thread","latestModel":"current","totalTokens":10,"lastUsedAt":"2026-11-09T11:00:00Z"}"#),
            "codex:child": try session(#"{"client":"codex","sessionId":"child","parentSessionId":"main","latestModel":"child-only","totalTokens":5,"lastUsedAt":"2026-11-09T12:00:00Z"}"#)
        ]
        let row = try #require(SessionListEntry.rows(sessions).first)
        #expect(row.session?.latestModel == "current")
        #expect(row.tokens == 105)
    }

    @Test func sessionFiltersKeepWholeCrossToolConversations() throws {
        let sessions = [
            "codex:parent": try decode(#"{"client":"codex","sessionId":"parent","title":"Fix checkout","totalTokens":900,"projectLabel":"Store"}"#),
            "claude:child": try decode(#"{"client":"claude","sessionId":"child","parentClient":"codex","parentSessionId":"parent","title":"Verify receipt","totalTokens":100}"#)
        ]
        let whole = try #require(SessionListEntry.rows(sessions).first)
        for client in [nil, "codex", "claude"] {
            let rows = SessionListEntry.rows(sessions, query: "Store receipt", client: client)
            #expect(rows.map(\.id) == [whole.id])
            #expect(rows.first?.tokens == 1_000)
            #expect(rows.first?.members.count == 2)
        }
        #expect(SessionListEntry.rows(sessions, client: "cursor").isEmpty)
        #expect(SessionListEntry.rows(sessions, query: "Store missing").isEmpty)
    }

    @Test func sessionGroupSummarizesAllRunsButKeepsMainContext() throws {
        let sessions = [
            "codex:parent": try decode(#"{"client":"codex","sessionId":"parent","totalTokens":900,"messageCount":4,"inputTokens":90,"cacheReadTokens":10,"cacheWriteTokens":0,"timedOutputTokens":500,"outputTokens":100,"timedDurationMs":1000,"contextTokens":20,"contextWindow":100,"lastUsedAt":"2026-11-09T10:00:00Z"}"#),
            "codex:child": try decode(#"{"client":"codex","sessionId":"child","parentSessionId":"parent","totalTokens":450,"messageCount":2,"inputTokens":10,"cacheReadTokens":290,"cacheWriteTokens":0,"timedOutputTokens":60,"outputTokens":200,"timedDurationMs":3000,"contextTokens":80,"contextWindow":100,"lastUsedAt":"2026-11-09T10:05:00Z"}"#)
        ]
        let now = try #require(Date.hubTimestamp(from: "2026-11-09T10:06:00Z"))
        let entry = try #require(SessionListEntry.rows(sessions, now: now).first)
        let metrics = SessionMetrics(entry)
        #expect(metrics.calls == 6)
        #expect(metrics.cacheHitPercent == 75)
        #expect(metrics.speed == 40)
        #expect(entry.session?.contextUsedPercent(at: now) == 20)
        #expect(entry.lastActivity == sessions["codex:child"]?.lastActivity)
        let summary = entry.activitySummary(now: now, locale: Locale(identifier: "en_US"))
        #expect(summary.contains("6 calls"))
        #expect(summary.contains("40 tok/s"))
    }

    @Test func sessionTimeKeepsEveningHoursAndShowsDatesBeforeToday() throws {
        let date = try #require(Calendar.current.date(from: DateComponents(year: 2026, month: 10, day: 9, hour: 21, minute: 7)))
        let session = try decode(#"{"client":"codex","lastUsedAt":"\#(date.ISO8601Format())","totalTokens":20}"#)
        let row = try #require(SessionListEntry.rows(["codex:1": session]).first)
        #expect(row.activityTime(now: date) == "21:07")
        #expect(row.activityTime(now: date.addingTimeInterval(86400)) == "10/09 21:07")
    }

    @Test func unnamedSessionsUseProjectOnlyOnTheList() throws {
        var session = try decode(#"{"client":"codex","projectLabel":"  App  ","totalTokens":99,"reasoningEffort":"high","latestModel":"gpt-6"}"#)
        session.sourceDeviceName = "Office Mac"
        let row = try #require(SessionListEntry.rows(["codex:1": session], query: "Office high").first)
        #expect(row.listProject == "App")
        #expect(row.title(locale: Locale(identifier: "en_US")) == "Codex · gpt-6 · high")
        #expect(row.identity(locale: Locale(identifier: "en_US"), includeClient: false) == "gpt-6 · high")
        session.title = "Named"
        #expect(SessionListEntry.rows(["codex:1": session]).first?.listProject == nil)
    }

    @Test func latestModelKeepsHistoricalModelBreakdownAndSearch() throws {
        let session = try JSONDecoder().decode(SessionUsage.self, from: Data(#"{"client":"codex","archived":true,"latestModel":"recent","models":{"old":90,"recent":10}}"#.utf8))
        #expect(session.modelSummary == "recent +1")
        #expect(session.modelEntries.map(\.id) == ["old", "recent"])
        #expect(session.matches("recent"))
        var unknown = session
        unknown.latestModel = nil
        #expect(unknown.modelSummary == String(localized: "\(2) models"))
        unknown.latestModel = "configured"
        #expect(unknown.modelSummary == "configured +2")
        #expect(unknown.matches("configured"))
        let clear = try JSONDecoder().decode(SessionUsage.self, from: Data(#"{"latestModel":null,"models":{"old":1}}"#.utf8))
        #expect(clear.modelSummary == "old")
    }

    @Test func lifetimeActiveDaysRequireCompleteHistory() throws {
        for flag in ["true", "false", "null"] {
            let summary = try JSONDecoder().decode(HistorySummary.self, from: Data("{\"activeDays\":900,\"activeDaysComplete\":\(flag)}".utf8))
            #expect(summary.lifetimeActiveDays == (flag == "true" ? 900 : nil))
        }
    }

    @Test func reasoningEffortPersistsWithoutContextOrCacheAndUsesCanonicalBounds() throws {
        for client in ["codex", "claude"] {
            for effort in ["high", "xhigh", "max", "None", "custom_1", String(repeating: "a", count: 32)] {
                let data: [String: Any] = ["client": client, "reasoningEffort": "  \(effort)  ", "archived": true]
                let session = try JSONDecoder().decode(SessionUsage.self, from: JSONSerialization.data(withJSONObject: data))
                #expect(session.displayReasoningEffort == effort)
                #expect(session.contextUsedPercent(at: .now) == nil)
                #expect(session.cacheMinutesRemaining(at: .now) == nil)
            }
            for effort in ["", "unknown", "UNKNOWN", "bad value", "1high", "high\nother", "éffort", String(repeating: "a", count: 33)] {
                let session = try JSONDecoder().decode(SessionUsage.self, from: JSONSerialization.data(withJSONObject: ["client": client, "reasoningEffort": effort]))
                #expect(session.displayReasoningEffort == nil)
            }
        }
        #expect(try decode(#"{"client":"cursor","reasoningEffort":"high"}"#).displayReasoningEffort == nil)
        #expect(try decode(#"{"client":"codex","reasoningEffort":null}"#).displayReasoningEffort == nil)
        #expect(try decode(#"{"client":"claude"}"#).displayReasoningEffort == nil)
    }

    @Test func capsSpeedAtMeasuredOutputAndKeepsAbsentDurationsUnknown() throws {
        let value = try decode(#"{"totalTokens":100,"outputTokens":20,"timedOutputTokens":50,"timedDurationMs":2000}"#)
        #expect(value.outputTokensPerSecond == 10)
        #expect(try decode(#"{"outputTokens":0,"timedOutputTokens":50,"timedDurationMs":2000}"#).outputTokensPerSecond == nil)
    }

    @Test func modelBreakdownSearchIncludesAllSuppliedModels() throws {
        let value = try decode(#"{"models":{"gpt-6":100,"claude-opus":20,"empty":0}}"#)
        #expect(value.modelEntries.map(\.id) == ["gpt-6", "claude-opus"])
        #expect(value.matches("claude"))
        #expect(!value.matches("empty"))
    }

    @Test func cacheShareRequiresKnownComponentsAndCacheTraffic() throws {
        #expect(try decode(#"{"totalTokens":100,"inputTokens":20,"cacheReadTokens":60,"cacheWriteTokens":20}"#).cacheHitPercent == 60)
        #expect(try decode(#"{"totalTokens":20,"inputTokens":20,"cacheReadTokens":0,"cacheWriteTokens":0}"#).cacheHitPercent == nil)
        #expect(try decode(#"{"totalTokens":20,"cacheReadTokens":10}"#).cacheHitPercent == nil)
        #expect(try decode(#"{"totalTokens":20,"tokenDataUnavailable":true,"inputTokens":0,"cacheReadTokens":10,"cacheWriteTokens":0}"#).cacheHitPercent == nil)
    }

    @Test func contextSurvivesTurnEndButExpiresAndRejectsFutureOrArchivedReads() throws {
        let now = try #require(Date.hubTimestamp(from: "2026-10-09T00:00:00Z"))
        let recent = try decode(#"{"lastUsedAt":"2026-10-08T23:59:00Z","contextTokens":20,"contextWindow":100,"turnEnded":true}"#)
        #expect(recent.contextUsedPercent(at: now) == 20)
        #expect(recent.contextUsedPercent(at: now.addingTimeInterval(601)) == nil)
        #expect(try decode(#"{"lastUsedAt":"2026-10-09T00:01:00Z","contextTokens":20,"contextWindow":100}"#).contextUsedPercent(at: now) == nil)
        #expect(try decode(#"{"lastUsedAt":"2026-10-08T23:59:00Z","contextTokens":20,"contextWindow":100,"archived":true}"#).contextUsedPercent(at: now) == nil)
    }

    @Test func usageBarsMatchDesktopScaleWithoutInventingZero() {
        #expect(UsageRowPresentation.fraction(nil, maximum: 100) == nil)
        #expect(UsageRowPresentation.fraction(.nan, maximum: 100) == nil)
        #expect(UsageRowPresentation.fraction(0, maximum: 100) == 0)
        #expect(UsageRowPresentation.fraction(100, maximum: 100) == 1)
        #expect(UsageRowPresentation.fraction(0.1, maximum: 100) == 0.02)
        #expect(abs((UsageRowPresentation.fraction(0.1, maximum: 0.3) ?? 0) - 1.0 / 3.0) < 1e-12)
        #expect(UsageRowPresentation.maximum([nil, .nan, -1, 0, 0.3]) == 0.3)
        #expect(UsageRowPresentation.share(25, total: 100) == 0.25)
    }

    @Test func promptCacheFollowsDesktopExpiryArchiveClientAndClockRules() throws {
        let now = try #require(Date.hubTimestamp(from: "2026-10-09T00:00:00Z"))
        let active = try decode(#"{"client":"claude","lastUsedAt":"2026-10-08T23:40:00Z","promptCache":{"observedAt":"2026-10-08T23:40:30Z","ttlSeconds":3600}}"#)
        #expect(active.contextUsedPercent(at: now) == nil)
        #expect(active.cacheMinutesRemaining(at: now) == 41)
        #expect(active.cacheMinutesRemaining(at: now.addingTimeInterval(2430)) == nil)
        var archived = active; archived.archived = true
        #expect(archived.cacheMinutesRemaining(at: now) == nil)
        #expect(try decode(#"{"client":"claude","promptCache":{"observedAt":"2026-10-09T00:00:01Z","ttlSeconds":3600}}"#).cacheMinutesRemaining(at: now) == nil)
        #expect(try decode(#"{"client":"cursor","promptCache":{"observedAt":"2026-10-08T23:59:00Z","ttlSeconds":300}}"#).cacheMinutesRemaining(at: now) == nil)
        #expect(try decode(#"{"client":"claude","promptCache":{"observedAt":"2026-10-08T23:59:00Z","ttlSeconds":300}}"#).cacheMinutesRemaining(at: now) == 4)
        #expect(try decode(#"{"client":"claude","promptCache":{"observedAt":"2026-10-08T23:59:00Z","ttlSeconds":999}}"#).cacheMinutesRemaining(at: now) == nil)
        #expect(try decode(#"{"client":"claude","promptCache":null}"#).cacheMinutesRemaining(at: now) == nil)
    }

    @Test func legacyCodexCacheEstimatesStayHiddenWithoutLosingAccountingOrContext() throws {
        let now = try #require(Date.hubTimestamp(from: "2026-10-09T00:00:00Z"))
        for ttl in [300, 1800, 3600] {
            let data: [String: Any] = [
                "client": "codex", "totalTokens": 100, "inputTokens": 20,
                "cacheReadTokens": 60, "cacheWriteTokens": 20,
                "lastUsedAt": "2026-10-08T23:59:00Z", "contextTokens": 20, "contextWindow": 100,
                "promptCache": ["observedAt": "2026-10-08T23:59:00Z", "ttlSeconds": ttl]
            ]
            let session = try JSONDecoder().decode(SessionUsage.self, from: JSONSerialization.data(withJSONObject: data))
            #expect(session.cacheMinutesRemaining(at: now) == nil)
            #expect(session.cacheHitPercent == 60)
            #expect(session.cacheReadTokens == 60)
            #expect(session.cacheWriteTokens == 20)
            #expect(session.contextUsedPercent(at: now) == 20)
        }
    }

    @Test func backgroundReviewGroupsSortByActivityWithoutGuessingFromTitles() throws {
        let sessions = [
            "review-old": try decode(#"{"client":"codex","totalTokens":200,"costUsd":0.2,"sessionKind":"background-review","lastUsedAt":"2026-10-08T23:00:00Z"}"#),
            "review-new": try decode(#"{"client":"codex","totalTokens":100,"costUsd":0.1,"sessionKind":"background-review","lastUsedAt":"2026-10-09T00:00:00Z"}"#),
            "interactive": try decode(#"{"client":"codex","totalTokens":50,"title":"Review PR","lastUsedAt":"2026-10-08T22:00:00Z"}"#),
            "zero": try decode(#"{"client":"codex","totalTokens":0}"#)
        ]
        let rows = SessionListEntry.rows(sessions)
        #expect(rows.map(\.id) == ["session-group:codex-auto-review", "interactive"])
        #expect(rows.first?.tokens == 300)
        #expect(abs((rows.first?.cost ?? 0) - 0.3) < 1e-12)
        #expect(rows.first?.reviews.map(\.key) == ["review-new", "review-old"])
        #expect(SessionListEntry.rows(sessions, query: "Review PR").count == 1)
    }

    @Test func botGroupingKeepsMixedModelsAndTotalsWithActivityOrderAndSearch() throws {
        let sessions = [
            "cursor:sand-subagent-1": try decode(#"{"client":"cursor","totalTokens":10,"costUsd":0.1,"models":{"claude":10},"lastUsedAt":"2026-10-09T00:03:00Z"}"#),
            "cursor:regular-bot": try decode(#"{"client":"cursor","sessionId":"regular-bot","totalTokens":20,"costUsd":0.2,"models":{"grok-bot-default":10,"claude":10},"lastUsedAt":"2026-10-09T00:01:00Z"}"#),
            "interactive": try decode(#"{"client":"cursor","totalTokens":5,"costUsd":0.01,"title":"Use Grok Bot","models":{"grok":5},"lastUsedAt":"2026-10-09T00:02:00Z"}"#),
            "review": try decode(#"{"client":"codex","totalTokens":40,"costUsd":0.3,"sessionKind":"background-review","lastUsedAt":"2026-10-09T00:00:00Z"}"#)
        ]
        let rows = SessionListEntry.rows(sessions)
        #expect(rows.map(\.id) == ["session-group:cursor-grok-bot", "interactive", "session-group:codex-auto-review"])
        #expect(rows.first?.reviews.count == 2)
        #expect(rows.first?.tokens == 30)
        #expect(abs((rows.first?.cost ?? 0) - 0.3) < 1e-12)
        #expect(rows.reduce(0) { $0 + ($1.tokens ?? 0) } == 75)
        #expect(SessionListEntry.rows(sessions, query: "claude").first?.reviews.count == 2)
        #expect(SessionListEntry.rows(sessions, query: "Grok Bot").first?.reviews.count == 2)
        #expect(try decode(#"{"client":"codex","sessionId":"sand-subagent-x","models":{"grok-bot-default":1}}"#).isGrokBot(key: "") == false)
        #expect(try decode(#"{"client":"cursor","models":{"grok-bot-default":0}}"#).isGrokBot(key: "") == false)
        #expect(try decode(#"{"client":"cursor","sessionId":"sand-subagent-x","grokBotSession":false}"#).isGrokBot(key: "") == false)
    }

    @Test func botIdentityJoinsRawPeriodsBeforeAliasProjectionWithoutChangingPeriodTotals() throws {
        let today = try JSONDecoder().decode(UsagePeriod.self, from: Data(#"{"sessions":{"cursor:room":{"client":"cursor","sessionId":"room","totalTokens":5,"models":{"claude":5}}}}"#.utf8))
        let total = try JSONDecoder().decode(UsagePeriod.self, from: Data(#"{"sessions":{"cursor:room":{"client":"cursor","sessionId":"room","totalTokens":99,"models":{"grok-bot-default":99}}}}"#.utf8))
        let ids = SessionListEntry.grokBotIDs(["today": today, "allTime": total])
        let rows = SessionListEntry.rows(today.sessions ?? [:], grokBotIDs: ids)
        #expect(rows.first?.group == .grokBot)
        #expect(rows.first?.tokens == 5)
        #expect(SessionListEntry.grokBotIDs(["allTime": total], authoritative: []).isEmpty)
        var aliased = try #require(total.sessions?["cursor:room"])
        aliased.grokBotSession = aliased.isGrokBot(key: "cursor:room")
        aliased.models = ["Custom display name": 99]
        #expect(SessionListEntry.rows(["cursor:room": aliased]).first?.group == .grokBot)
        let now = try #require(Date.hubTimestamp(from: "2026-10-09T00:04:00Z"))
        #expect(SessionPreviewPresentation.make(SessionListEntry.rows(["cursor:room": aliased], now: now), now: now).rows.isEmpty)
    }

    @Test func previewRunsFirstThenRecentActivityWithStableOrder() throws {
        let now = try #require(Date.hubTimestamp(from: "2026-10-09T00:00:00Z"))
        let sessions = [
            "run-old": try decode(#"{"client":"codex","totalTokens":10,"lastUsedAt":"2026-10-08T23:50:00Z","turnEnded":false}"#),
            "done-recent": try decode(#"{"client":"claude","totalTokens":999,"lastUsedAt":"2026-10-08T23:59:30Z","turnEnded":true}"#),
            "run-new": try decode(#"{"client":"claude","totalTokens":5,"lastUsedAt":"2026-10-08T23:59:50Z","turnEnded":false}"#),
            "done-stale": try decode(#"{"client":"codex","totalTokens":7,"lastUsedAt":"2026-10-08T20:00:00Z","turnEnded":true}"#),
        ]
        #expect(SessionPreviewPresentation.make(SessionListEntry.rows(sessions, now: now), now: now).rows.map(\.id) == ["run-new", "run-old", "done-recent"])
        #expect(SessionPreviewPresentation.make(SessionListEntry.rows(sessions, now: now), now: now).running == 2)
    }

    @Test func previewDropsBackgroundReviewsAndKeepsUnknownUsage() throws {
        let now = try #require(Date.hubTimestamp(from: "2026-10-09T00:00:00Z"))
        let sessions = [
            "review": try decode(#"{"client":"codex","totalTokens":500,"sessionKind":"background-review","lastUsedAt":"2026-10-08T23:59:59Z"}"#),
            "reasonix-stats:1": try decode(#"{"client":"reasonix","totalTokens":10,"lastUsedAt":"2026-10-08T23:59:58Z"}"#),
            "reasonix-live": try decode(#"{"client":"reasonix","totalTokens":10,"lastUsedAt":"2026-10-08T23:59:57Z"}"#),
            "zero": try decode(#"{"client":"codex","totalTokens":0,"lastUsedAt":"2026-10-08T23:59:56Z"}"#),
            "unknown": try decode(#"{"client":"codex","totalTokens":0,"tokenDataUnavailable":true,"lastUsedAt":"2026-10-08T23:59:55Z"}"#),
        ]
        #expect(SessionPreviewPresentation.make(SessionListEntry.rows(sessions, now: now), now: now).rows.map(\.id) == ["reasonix-live", "unknown"])
        #expect(SessionPreviewPresentation.make(SessionListEntry.rows(sessions, now: now), now: now).running == 2)
    }

    @Test func previewKeepsWaitingSessionsPastLimitAndRechecksExpiry() async throws {
        let now = try #require(Date.hubTimestamp(from: "2026-10-09T00:00:00Z"))
        var usage = UsagePeriod.unknown
        usage.sessions = [
            "recent": try decode(#"{"client":"codex","totalTokens":100,"lastUsedAt":"2026-10-08T23:59:55Z","turnEnded":true}"#),
            "paused": try decode(#"{"client":"codex","totalTokens":50,"lastUsedAt":"2026-10-08T18:00:00Z"}"#),
            "busy": try decode(#"{"client":"claude","totalTokens":30,"lastUsedAt":"2026-10-08T15:00:00Z"}"#)
        ]
        usage.sessionActivity = [
            "paused": LiveSessionActivity(state: "waiting", observedAt: "2026-10-08T23:59:50Z"),
            "busy": LiveSessionActivity(state: "running", observedAt: "2026-10-08T23:59:50Z")
        ]
        let source = SessionSource(usage: usage, stats: nil)
        let preview: @Sendable (SessionSource, Date) -> SessionPreviewPresentation = { source, date in
            SessionPreviewPresentation.make(source.entries(now: date), now: date, limit: 1)
        }
        let fresh = await source.prepared(at: now, using: preview)
        #expect(fresh.rows.map(\.id) == ["busy", "paused"])
        #expect(fresh.running == 1)
        let expired = await source.prepared(at: now.addingTimeInterval(30), using: preview)
        #expect(expired.rows.map(\.id) == ["recent"])
        #expect(expired.running == 0)
    }

    @Test func previewCapsRowsAndTieBreaksByTokensCostThenKey() throws {
        let now = try #require(Date.hubTimestamp(from: "2026-10-09T00:00:00Z"))
        let sessions = [
            "b": try decode(#"{"client":"codex","totalTokens":10,"lastUsedAt":"2026-10-08T20:00:00Z","turnEnded":true}"#),
            "a": try decode(#"{"client":"claude","totalTokens":10,"lastUsedAt":"2026-10-08T20:00:00Z","turnEnded":true}"#),
            "costly": try decode(#"{"client":"claude","totalTokens":10,"costUsd":0.1,"lastUsedAt":"2026-10-08T20:00:00Z","turnEnded":true}"#),
            "big": try decode(#"{"client":"codex","totalTokens":20,"lastUsedAt":"2026-10-08T20:00:00Z","turnEnded":true}"#),
            "older": try decode(#"{"client":"claude","totalTokens":999,"lastUsedAt":"2026-10-08T19:00:00Z","turnEnded":true}"#),
        ]
        #expect(SessionPreviewPresentation.make(SessionListEntry.rows(sessions, now: now), now: now).rows.map(\.id) == ["big", "costly", "a"])
        #expect(SessionPreviewPresentation.make(SessionListEntry.rows(sessions, now: now), now: now, limit: 5).rows.map(\.id) == ["big", "costly", "a", "b", "older"])
        #expect(SessionPreviewPresentation.make(SessionListEntry.rows(sessions, now: now), now: now).running == 0)
    }

    @Test func aliasesRespectGroupingManualPrecedenceAndRetainSourcePrices() throws {
        let ids = ["vendor/gpt-6", "gpt-6", "vendor/standalone"]
        let duplicates = ModelAliasSettings(modelAliasGrouping: "duplicates").resolver(modelIDs: ids)
        #expect(duplicates["vendor/gpt-6"] == "gpt-6")
        #expect(duplicates["vendor/standalone"] == "vendor/standalone")
        let prefix = ModelAliasSettings(modelAliases: ["gpt-6": "My model"], modelAliasGrouping: "prefix").resolver(modelIDs: ids)
        #expect(prefix["vendor/gpt-6"] == "My model")
        #expect(prefix["vendor/standalone"] == "standalone")
        let manual = ModelAliasSettings(modelAliases: ["VENDOR/GPT_6": "Manual"], modelAliasGrouping: "off").resolver(modelIDs: ids)
        #expect(manual["vendor/gpt-6"] == "Manual")
        #expect(ModelAliasSettings.fold(["vendor/gpt-6": 0.00123, "gpt-6": 0.00456], using: duplicates)?["gpt-6"] == 0.00579)
        #expect(MetricFormatter.usageCostFromUSD(0.00123, currency: .usd) == "$0.0012")
        #expect(MetricFormatter.usageCostFromUSD(10.00123, currency: .usd) == "$10.00")
        #expect(MetricFormatter.usageCostFromUSD(0.0123, currency: .hkd) == "HK$0.0959")
    }

    private func decode(_ json: String) throws -> SessionUsage {
        try JSONDecoder().decode(SessionUsage.self, from: Data(json.utf8))
    }

    @Test func keepsUnknownUsageAndTurnStateDistinctFromZeroAndFalse() throws {
        let unknown = try decode(#"{"client":"codex","totalTokens":0,"tokenDataUnavailable":true}"#)
        #expect(unknown.measuredTokens == nil)
        #expect(unknown.turnEnded == nil)
        #expect(unknown.outputTokensPerSecond == nil)
        let measured = try decode(#"{"totalTokens":0,"turnEnded":false}"#)
        #expect(measured.measuredTokens == 0)
        #expect(measured.turnEnded == false)
    }

    @Test func usesOnlyCanonicalTitleAndSearchesSuppliedMetadata() throws {
        let privateSession = try decode(#"{"client":"codex","preview":"secret prompt","firstUserMessage":"secret prompt"}"#)
        #expect(privateSession.displayTitle == nil)
        #expect(!privateSession.matches("secret"))
        let titled = try decode(#"{"title":"  Fix\n  sidebar  ","projectLabel":"Token Monitor","models":{"gpt-6":100,"gpt-5":2}}"#)
        #expect(titled.displayTitle == "Fix sidebar")
        #expect(titled.matches("monitor"))
        #expect(titled.modelEntries.first?.id == "gpt-6")
    }

    @Test func combinedSessionsTakeTheNewestObservationWhicheverTranscriptIsNewer() throws {
        let now = try #require(Date.hubTimestamp(from: "2026-10-09T00:00:00Z"))
        let ended = try decode(#"{"client":"claude","totalTokens":10,"lastUsedAt":"2026-10-08T23:59:00Z","turnEnded":true,"liveActivity":{"state":"idle","observedAt":"2026-10-08T23:59:40Z"}}"#)
        let running = try decode(#"{"client":"claude","totalTokens":5,"lastUsedAt":"2026-10-08T22:00:00Z","liveActivity":{"state":"running","observedAt":"2026-10-08T23:59:55Z"}}"#)
        for combined in [ended.combiningUsage(with: running, now: now), running.combiningUsage(with: ended, now: now)] {
            #expect(combined.totalTokens == 15)
            #expect(combined.lastUsedAt == ended.lastUsedAt)
            #expect(combined.activityState(at: now) == .running)
        }
    }

    @Test func derivesThroughputOnlyFromMeasuredDurations() throws {
        let session = try decode(#"{"totalTokens":10000,"timedOutputTokens":200,"timedDurationMs":4000}"#)
        #expect(session.outputTokensPerSecond == 50)
        #expect(try decode(#"{"timedOutputTokens":200,"timedDurationMs":0}"#).outputTokensPerSecond == nil)
    }

    // MARK: - Session groups (mirrors groupSubagentRows in sessionRows.js)

    @Test func foldsSubagentsUnderTheirVisibleParentCountingUsageOnce() throws {
        let now = try #require(Date.hubTimestamp(from: "2026-10-09T00:00:00Z"))
        let sessions = [
            "codex:parent": try decode(#"{"client":"codex","sessionId":"parent","totalTokens":100,"lastUsedAt":"2026-10-08T23:00:00Z"}"#),
            "codex:child": try decode(#"{"client":"codex","sessionId":"child","parentSessionId":"parent","totalTokens":30,"lastUsedAt":"2026-10-08T23:30:00Z"}"#),
            "claude:other": try decode(#"{"client":"claude","sessionId":"other","totalTokens":10,"lastUsedAt":"2026-10-08T22:00:00Z"}"#),
        ]
        let rows = SessionListEntry.rows(sessions, now: now)
        #expect(rows.count == 2)
        let group = try #require(rows.first { $0.isSessionGroup })
        #expect(group.id == "session-group:subagents:codex:parent")
        #expect(group.tokens == 130)
        #expect(group.subagentCount == 1)
        #expect(group.members.map(\.key) == ["codex:parent", "codex:child"])
        #expect(group.members.map { $0.isMain } == [true, false])
    }

    @Test func keepsSubagentAsRowWhenItsParentIsOutsideTheList() throws {
        let sessions = [
            "codex:child": try decode(#"{"client":"codex","sessionId":"child","parentSessionId":"absent","totalTokens":30}"#),
        ]
        let rows = SessionListEntry.rows(sessions)
        #expect(rows.count == 1)
        #expect(rows[0].isSessionGroup == false)
        #expect(rows[0].session?.isSubagent == true)
        #expect(rows[0].session?.parentKey == "session:codex:absent")
    }

    @Test func foldsSameT3ConversationAsMainsNotSubagents() throws {
        let now = try #require(Date.hubTimestamp(from: "2026-10-09T00:00:00Z"))
        let sessions = [
            "claude:a": try decode(#"{"client":"claude","sessionId":"a","t3ThreadId":"thread-1","totalTokens":40,"lastUsedAt":"2026-10-08T23:00:00Z"}"#),
            "codex:b": try decode(#"{"client":"codex","sessionId":"b","t3ThreadId":"thread-1","totalTokens":60,"lastUsedAt":"2026-10-08T23:30:00Z"}"#),
        ]
        let rows = SessionListEntry.rows(sessions, now: now)
        #expect(rows.count == 1)
        let group = try #require(rows.first)
        #expect(group.isSessionGroup)
        #expect(group.subagentCount == 0)
        #expect(group.tokens == 100)
        #expect(group.members.allSatisfy { $0.isMain })
    }

    @Test func countsDistinctSubagentConversationsNotAccountingRows() throws {
        let now = try #require(Date.hubTimestamp(from: "2026-10-09T00:00:00Z"))
        let sessions = [
            "codex:main": try decode(#"{"client":"codex","sessionId":"main","totalTokens":100,"lastUsedAt":"2026-10-08T23:00:00Z"}"#),
            // Two rollouts of one delegated conversation share its native identity.
            "codex:sub-a": try decode(#"{"client":"codex","sessionId":"sub-a","parentSessionId":"main","nativeSessionId":"11111111-2222-3333-4444-555555555555","totalTokens":10,"lastUsedAt":"2026-10-08T23:10:00Z"}"#),
            "codex:sub-b": try decode(#"{"client":"codex","sessionId":"sub-b","parentSessionId":"main","nativeSessionId":"11111111-2222-3333-4444-555555555555","totalTokens":20,"lastUsedAt":"2026-10-08T23:20:00Z"}"#),
            "codex:sub-c": try decode(#"{"client":"codex","sessionId":"sub-c","parentSessionId":"main","nativeSessionId":"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee","totalTokens":5,"lastUsedAt":"2026-10-08T23:15:00Z"}"#),
        ]
        let group = try #require(SessionListEntry.rows(sessions, now: now).first)
        #expect(group.isSessionGroup)
        #expect(group.tokens == 135)
        #expect(group.subagentCount == 2)
        #expect(group.members.filter { $0.isMain }.map(\.key) == ["codex:main"])
    }

    @Test func backgroundReviewsKeepTheirOwnAggregate() throws {
        let sessions = [
            "codex:main": try decode(#"{"client":"codex","sessionId":"main","totalTokens":10}"#),
            "codex:rev": try decode(#"{"client":"codex","sessionId":"rev","parentSessionId":"main","sessionKind":"background-review","totalTokens":5}"#),
        ]
        let rows = SessionListEntry.rows(sessions)
        #expect(rows.count == 2)
        #expect(rows.contains { $0.group == .codexAutoReview })
        #expect(rows.contains { $0.id == "codex:main" && !$0.isSessionGroup })
    }

    // MARK: - Activity state (mirrors sessionActivityState in sessionLive.js)

    @Test func activityStateFollowsLiveTranscriptAndWaitingRules() throws {
        let now = try #require(Date.hubTimestamp(from: "2026-10-09T00:00:00Z"))
        let recent = "2026-10-08T23:59:30Z"
        #expect(try decode(#"{"client":"codex","lastUsedAt":"\#(recent)"}"#).activityState(at: now) == .running)
        #expect(try decode(#"{"client":"codex","lastUsedAt":"\#(recent)","turnEnded":true}"#).activityState(at: now) == .ended)
        #expect(try decode(#"{"client":"codex","lastUsedAt":"\#(recent)","waitingForInput":true}"#).activityState(at: now) == .waiting)
        // waitingForInput is a Codex-only reading.
        #expect(try decode(#"{"client":"claude","lastUsedAt":"\#(recent)","waitingForInput":true}"#).activityState(at: now) == .running)
        #expect(try decode(#"{"client":"codex","lastUsedAt":"2026-10-08T23:40:00Z"}"#).activityState(at: now) == .idle)
        #expect(try decode(#"{"client":"codex","lastUsedAt":"\#(recent)","archived":true}"#).activityState(at: now) == .idle)
    }

    @Test func liveActivityWinsInsideItsLeaseThenFallsBack() throws {
        let now = try #require(Date.hubTimestamp(from: "2026-10-09T00:00:00Z"))
        let live = #"{"client":"claude","lastUsedAt":"2026-10-08T23:50:00Z","liveActivity":{"state":"running","observedAt":"2026-10-08T23:59:50Z"}}"#
        #expect(try decode(live).activityState(at: now) == .running)
        // The lease is thirty seconds; an older observation falls back to the transcript.
        #expect(try decode(live).activityState(at: now.addingTimeInterval(31)) == .idle)
        let waiting = #"{"client":"claude","lastUsedAt":"2026-10-08T23:50:00Z","liveActivity":{"state":"waiting","observedAt":"2026-10-08T23:59:50Z"}}"#
        #expect(try decode(waiting).activityState(at: now) == .waiting)
        // Future and unknown observations never replace the transcript reading.
        let future = #"{"client":"claude","lastUsedAt":"2026-10-08T23:59:30Z","liveActivity":{"state":"idle","observedAt":"2026-10-09T00:10:00Z"}}"#
        #expect(try decode(future).activityState(at: now) == .running)
        let unknown = #"{"client":"claude","lastUsedAt":"2026-10-08T23:59:30Z","liveActivity":{"state":"unknown","observedAt":"2026-10-08T23:59:50Z"}}"#
        #expect(try decode(unknown).activityState(at: now) == .running)
        // Non-activity clients never consume liveActivity.
        let cursor = #"{"client":"cursor","lastUsedAt":"2026-10-08T23:49:59Z","liveActivity":{"state":"running","observedAt":"2026-10-08T23:59:50Z"}}"#
        #expect(try decode(cursor).activityState(at: now) == .idle)
    }

    @Test func sessionActivityOverlayJoinsNewerObservations() throws {
        let now = try #require(Date.hubTimestamp(from: "2026-10-09T00:00:00Z"))
        let period = try JSONDecoder().decode(UsagePeriod.self, from: Data(#"""
            {"sessions":{"claude:s1":{"client":"claude","sessionId":"s1","totalTokens":5,"lastUsedAt":"2026-10-08T23:50:00Z"},
                         "cursor:c1":{"client":"cursor","sessionId":"c1","totalTokens":5,"lastUsedAt":"2026-10-08T23:59:30Z"}},
             "sessionActivity":{"claude:s1":{"state":"running","observedAt":"2026-10-08T23:59:55Z"},
                                "cursor:c1":{"state":"running","observedAt":"2026-10-08T23:59:55Z"}}}
            """#.utf8))
        let claude = try #require(period.sessions?["claude:s1"])
        #expect(period.sessionWithActivity("claude:s1", claude, now: now).activityState(at: now) == .running)
        let cursor = try #require(period.sessions?["cursor:c1"])
        #expect(period.sessionWithActivity("cursor:c1", cursor, now: now).liveActivity == nil)
    }
}
