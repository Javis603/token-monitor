import Foundation
import Testing
@testable import TokenMonitor

struct SourceFreshnessTests {
    @Test func spokenCostDistinguishesPartialUsageFromFreeOrUnknown() {
        func spoken(_ cost: Double?, unpriced: Double?) -> String {
            MetricFormatter.historyCostFromUSD(cost, unpricedTokens: unpriced, currency: .usd,
                                               spokenIn: Locale(identifier: "en_US"))
        }
        let amount = "$2.00"
        let partial = String(localized: "\(amount), excluding unpriced usage", locale: Locale(identifier: "en_US"))
        let unavailable = String(localized: "No data", locale: Locale(identifier: "en_US"))
        #expect(spoken(2, unpriced: 50) == partial)
        #expect(spoken(2, unpriced: 0) == "$2.00")
        #expect(spoken(0, unpriced: 50) == unavailable)
        #expect(spoken(0, unpriced: nil) == "$0.00")
        #expect(spoken(nil, unpriced: nil) == unavailable)
    }

    private func decode(_ json: String) throws -> HubStats {
        try JSONDecoder().decode(HubStats.self, from: Data(json.utf8))
    }

    @Test func sourceTimestampWinsOverTransportAndIgnoresFutureSources() throws {
        let now = try #require(Date.hubTimestamp(from: "2026-10-05T00:00:00Z"))
        let stats = try decode(#"{"updatedAt":"2026-10-05T00:00:00Z","devices":[{"updatedAt":"2026-10-01T00:00:00Z","stale":true},{"updatedAt":"2026-10-03T00:00:00Z","stale":true},{"updatedAt":"2099-01-01T00:00:00Z","stale":true}]}"#)
        let snapshot = TokenMonitorSharedPayload.Snapshot.make(stats: stats, history: .empty, now: now)
        #expect(snapshot.updatedAt == Date.hubTimestamp(from: "2026-10-03T00:00:00Z"))
        #expect(snapshot.sourceStale == true)
        #expect(try decode(#"{"updatedAt":"2026-10-05T00:00:00Z","devices":[{"updatedAt":"bad"}]}"#).sourceUpdatedAt(now: now) == nil)
        #expect(try decode(#"{"updatedAt":"2026-10-03T00:00:00Z"}"#).sourceUpdatedAt(now: now) == snapshot.updatedAt)
        #expect(TokenMonitorSharedPayload.Snapshot.make(stats: try decode("{}"), history: .empty).updatedAt == .distantPast)
    }

    @Test func unknownUsageSurvivesJSONRoundTripAndReportedZeroStaysZero() throws {
        let stats = try decode(#"{"periods":{"today":{"totalTokens":0,"costUsd":0,"capabilities":{"tokenComponents":false,"throughput":false},"unclassifiedTokens":12}}}"#)
        let snapshot = TokenMonitorSharedPayload.Snapshot.make(stats: stats, history: .empty)
        let loaded = try JSONDecoder().decode(TokenMonitorSharedPayload.Snapshot.self, from: JSONEncoder().encode(snapshot))
        #expect(loaded == snapshot)
        #expect(loaded.today.tokens == 0)
        #expect(loaded.today.cost == 0)
        #expect(!loaded.month.tokens.isFinite)
        #expect(!loaded.allTime.cost.isFinite)
        #expect(loaded.month.tokensKnown == false)
        #expect(loaded.today.tokenComponentsKnown == false)
        #expect(loaded.today.throughputKnown == false)
        #expect(loaded.today.unclassifiedTokens == 12)
        #expect(stats.period(.month).totalTokens == nil)
    }

    @Test func windowLabelsMatchCurrentProviderConventionsAndIdentityIgnoresReset() throws {
        func window(_ json: String) throws -> LimitWindow {
            try JSONDecoder().decode(LimitWindow.self, from: Data(json.utf8))
        }
        let session = try window(#"{"kind":"session","label":" "}"#)
        #expect(session.displayLabel(providerID: "commandcode") == "5-hour")
        #expect(session.displayLabel(providerID: "codex") == "Session")
        #expect(try window(#"{"kind":"billing"}"#).displayLabel(providerID: nil) == "Monthly")
        #expect(try window(#"{"kind":"weekly","label":" Fable "}"#).displayLabel(providerID: nil) == "Fable")
        #expect(try window(#"{"kind":"weekly","resetsAt":"a"}"#).id == window(#"{"kind":"weekly","resetsAt":"b"}"#).id)
    }

    @Test func providerStaleAndUnknownHistorySurviveSnapshotRoundTrip() throws {
        let now = try #require(Date.hubTimestamp(from: "2026-10-05T00:00:00Z"))
        let stats = try decode(#"{"limits":{"providers":[{"provider":"codex","updatedAt":"2026-10-05T00:00:00Z","stale":true,"windows":[{"kind":"weekly","remainingPercent":80}]},{"provider":"claude","updatedAt":"2099-01-01T00:00:00Z"}]}}"#)
        let history = try JSONDecoder().decode(UsageHistory.self, from: Data(#"{"daily":[{"date":"2026-10-01"},{"date":"2026-10-02","tokens":0,"cost":0}]}"#.utf8))
        let snapshot = TokenMonitorSharedPayload.Snapshot.make(stats: stats, history: history, now: now)
        let loaded = try JSONDecoder().decode(TokenMonitorSharedPayload.Snapshot.self, from: JSONEncoder().encode(snapshot))
        #expect(loaded == snapshot)
        #expect(loaded.limits.first(where: { $0.providerID == "codex" })?.sourceStale == true)
        #expect(loaded.limits.first(where: { $0.providerID == "claude" })?.updatedAt == nil)
        #expect(loaded.activity.first?.tokens.isNaN == true)
        #expect(loaded.activity.first?.cost.isNaN == true)
        #expect(loaded.activity.last?.tokens == 0)
        #expect(loaded.activity.last?.cost == 0)
    }

    #if os(iOS)
    @Test func activityContentPreservesSourceStaleWithoutDuplicatingQuotas() throws {
        let now = Date.now
        let stats = try decode("{\"updatedAt\":\"\(now.formatted(.iso8601))\",\"devices\":[{\"updatedAt\":\"\(now.formatted(.iso8601))\",\"stale\":true}],\"limits\":{\"providers\":[{\"provider\":\"codex\",\"status\":\"ok\",\"stale\":true,\"updatedAt\":\"\(now.formatted(.iso8601))\",\"windows\":[{\"kind\":\"weekly\",\"remainingPercent\":80}]}]}}")
        let snapshot = TokenMonitorSharedPayload.Snapshot.make(stats: stats, history: .empty, now: now)
        let state = LiveActivityController.contentState(
            snapshot: snapshot,
            preferences: .default,
            now: now
        )
        #expect(state.sourceStale == true)
        #expect(state.updatedAt == snapshot.updatedAt)
        #expect(snapshot.limits.first?.sourceStale == true)
        let encoded = try JSONEncoder().encode(state)
        #expect(!String(decoding: encoded, as: UTF8.self).contains("quotas"))
        #expect(try JSONDecoder().decode(ActivityState.self, from: encoded) == state)
    }

    @Test func activityAgentsCountRunningSessionsAndSpeedFollowsTimedOutput() throws {
        let now = Date.now
        func ago(_ minutes: Double) -> String { now.addingTimeInterval(-minutes * 60).formatted(.iso8601) }
        let stats = try decode("""
        {"periods":{"today":{"outputTokens":500,"timedOutputTokens":1000,"timedDurationMs":20000,"sessions":{
          "claude:a":{"client":"claude","lastUsedAt":"\(ago(1))"},
          "codex:b":{"client":"codex","lastUsedAt":"\(ago(3))"},
          "claude:c":{"client":"claude","lastUsedAt":"\(ago(2))"},
          "claude:done":{"client":"claude","lastUsedAt":"\(ago(1))","turnEnded":true},
          "cursor:old":{"client":"cursor","lastUsedAt":"\(ago(30))"}}},
        "month":{"sessions":{"claude:a":{"client":"claude","lastUsedAt":"\(ago(1))"}}}}}
        """)
        let snapshot = TokenMonitorSharedPayload.Snapshot.make(stats: stats, history: .empty, now: now)
        let state = LiveActivityController.contentState(snapshot: snapshot, preferences: .default, now: now)
        #expect(state.agents.running == 3)
        #expect(state.agents.clients == ["claude", "codex"])
        #expect(state.agents.rows?.map(\.client) == ["claude", "claude", "codex"])
        #expect(snapshot.today.outputTokensPerSecond == 25)
    }

    @Test func activityAgentsCountConversationGroupsLikeTheNotch() throws {
        let now = Date.now
        let at = now.addingTimeInterval(-1).formatted(.iso8601)
        func session(_ id: String, _ extra: [String: Any] = [:]) -> [String: Any] {
            ["client": "codex", "sessionId": id, "totalTokens": 1,
             "lastUsedAt": at, "turnEnded": false].merging(extra) { _, new in new }
        }
        let conversation = "11111111-1111-4111-8111-111111111111"
        let cases: [([String: Any], Int, Int)] = [
            (["today": ["sessions": ["codex:a": session("a"), "codex:b": session("b"), "codex:c": session("c"),
                "codex:child-a": session("child-a", ["parentSessionId": "a"]),
                "codex:child-b": session("child-b", ["parentSessionId": "b"])]]], 3, 0),
            (["today": ["sessions": ["codex:a": session("a", ["t3ThreadId": conversation]),
                "codex:b": session("b", ["t3ThreadId": conversation])]]], 1, 0),
            (["today": ["sessions": ["codex:a": session("a", ["nativeSessionId": conversation]),
                "codex:b": session("b", ["nativeSessionId": conversation])]]], 1, 0),
            (["today": ["sessions": ["codex:a": session("a"),
                "codex:review": session("review", ["sessionKind": "background-review"])]]], 1, 0),
            (["today": ["sessions": ["codex:a": session("a"),
                "codex:child": session("child", ["parentSessionId": "a", "waitingForInput": true])]]], 1, 0),
            (["today": ["sessions": ["codex:a": session("a", ["waitingForInput": true]),
                "codex:child": session("child", ["parentSessionId": "a", "waitingForInput": true])]]], 0, 1),
            (["today": ["sessions": ["codex:a": session("a"),
                "codex:child": session("child", ["parentSessionId": "missing"])]]], 2, 0),
            (["today": ["sessions": ["codex:a": session("a", ["turnEnded": true])]],
              "month": ["sessions": ["codex:a": session("a")]]], 1, 0),
            (["today": ["sessions": ["codex:a": session("a")],
                        "sessionActivity": ["codex:a": ["state": "idle", "observedAt": at]]]], 0, 0),
            (["month": ["sessions": ["codex:a": session("a", ["turnEnded": true])]],
              "today": ["sessions": ["codex:a": session("a")],
                        "sessionActivity": ["codex:a": ["state": "waiting", "observedAt": at]]]], 0, 1),
            (["month": ["sessions": ["codex:a": session("a", ["turnEnded": true])]],
              "today": ["sessionActivity": ["codex:a": ["state": "waiting", "observedAt": at]]]], 0, 1),
            (["today": ["sessions": ["codex:a": session("a", ["totalTokens": 0])]]], 1, 0),
            (["today": ["sessions": ["cursor:sand-subagent-a": ["client": "cursor", "sessionId": "sand-subagent-a",
                "totalTokens": 1, "lastUsedAt": at]]]], 0, 0),
            (["today": ["sessions": [
                "cursor:sand-subagent-a": ["client": "cursor", "sessionId": "sand-subagent-a", "totalTokens": 1, "lastUsedAt": at, "turnEnded": false],
                "cursor:sand-subagent-b": ["client": "cursor", "sessionId": "sand-subagent-b", "totalTokens": 1, "lastUsedAt": at, "turnEnded": false]]]], 1, 0)
        ]
        for (periods, running, waiting) in cases {
            let data = try JSONSerialization.data(withJSONObject: ["periods": periods])
            let stats = try JSONDecoder().decode(HubStats.self, from: data)
            let snapshot = TokenMonitorSharedPayload.Snapshot.make(stats: stats, history: .empty, now: now)
            #expect(snapshot.agents?.running == running)
            #expect((snapshot.agents?.waiting ?? 0) == waiting)
        }
    }

    @Test func widgetSnapshotExposesCreditsWindowsAsAmounts() throws {
        let now = Date.now
        let stats = try decode(#"{"limits":{"providers":[{"provider":"deepseek","status":"ok","balance":{"amount":20,"currency":"USD","monthSpend":80},"windows":[{"kind":"billing","metric":"credits"}]}]}}"#)
        let snapshot = TokenMonitorSharedPayload.Snapshot.make(stats: stats, history: .empty, now: now)
        #expect(snapshot.limits.first?.windows.first?.amount == 20)
        #expect(snapshot.limits.first?.windows.first?.currency == "USD")
        #expect(snapshot.limits.first?.windows.first?.remainingPercent == 20)
    }
    #endif
}


extension SourceFreshnessTests {
    @Test func calendarKeysStayOnTheirDayAndMonthInEveryTimeZone() throws {
        for id in ["America/Los_Angeles", "Pacific/Honolulu", "Asia/Hong_Kong", "Pacific/Kiritimati"] {
            let zone = try #require(TimeZone(identifier: id))
            var calendar = Calendar(identifier: .gregorian)
            calendar.timeZone = zone
            for key in ["2026-01", "2026-10"] {
                let date = try #require(Date.hubMonth(from: key, timeZone: zone))
                #expect(calendar.component(.year, from: date) == 2026)
                #expect(calendar.component(.month, from: date) == Int(key.suffix(2)))
            }
            let date = try #require(Date.hubDay(from: "2026-10-01", timeZone: zone))
            #expect(calendar.component(.day, from: date) == 1)
            #expect(calendar.component(.month, from: date) == 10)
        }
    }

    @Test func historyCostsRetainMissingPricesAndLegacyZeroRemainsFree() throws {
        let history = try JSONDecoder().decode(UsageHistory.self, from: Data(#"{"daily":[{"date":"2026-10-22","tokens":100,"cost":0,"unpricedTokens":100}],"monthly":[{"month":"2026-10","cost":2,"unpricedTokens":100}],"summary":{"totalCost":0,"unpricedTokens":100}}"#.utf8))
        let day = try #require(history.daily?.first)
        #expect(day.unpricedTokens == 100)
        #expect(history.monthly?.first?.unpricedTokens == 100)
        #expect(history.summary?.unpricedTokens == 100)
        #expect(MetricFormatter.historyCostFromUSD(0, unpricedTokens: day.unpricedTokens, currency: .usd) == "—")
        #expect(MetricFormatter.historyCostFromUSD(2, unpricedTokens: 100, currency: .usd) == "$2.00 + ?")
        #expect(MetricFormatter.historyCostFromUSD(0, unpricedTokens: nil, currency: .usd) == "$0.00")
        let week = try #require(UsageHistory.weeklyBuckets([day], timeZone: .gmt).first)
        #expect(week.unpricedTokens == 100)
        #expect(MetricFormatter.historyCostFromUSD(week.cost ?? 0, unpricedTokens: week.unpricedTokens, currency: .usd) == "—")
    }
}
