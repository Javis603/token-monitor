import Foundation
import Testing
@testable import TokenMonitor

struct SourceFreshnessTests {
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
        let legacy = try JSONDecoder().decode(TokenMonitorSharedPayload.Usage.self,
            from: Data(#"{"tokens":0,"cost":0,"cacheReadTokens":0,"outputTokens":0,"tools":[],"models":[]}"#.utf8))
        #expect(legacy.tokens == 0)
        #expect(legacy.tokensKnown == nil)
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
    @Test func activityContentPreservesSourceStaleAndCarriesQuotaFreshness() throws {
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
        #expect(state.quotas.first?.providerID == "codex")
        #expect(state.quotas.first?.stale == true)
        #expect(state.quotas.first?.windows.first?.remainingPercent == 80)
        let decoded = try JSONDecoder().decode(
            TokenMonitorActivityAttributes.ContentState.self,
            from: JSONEncoder().encode(state)
        )
        #expect(decoded == state)
    }

    @Test func activityQuotaAutoSkipsUnhealthyAndStaleProviders() throws {
        let now = Date.now
        let stats = try decode(#"{"limits":{"providers":[{"provider":"cursor","status":"notConfigured","windows":[{"remainingPercent":5}]},{"provider":"claude","status":"ok","windows":[{"remainingPercent":40}]},{"provider":"codex","status":"ok","windows":[{"remainingPercent":10}]}]}}"#)
        let snapshot = TokenMonitorSharedPayload.Snapshot.make(stats: stats, history: .empty, now: now)
        let state = LiveActivityController.contentState(
            snapshot: snapshot,
            preferences: .default,
            now: now
        )
        #expect(state.quotas.first?.providerID == "codex")

        #expect(state.quotas.map(\.providerID) == ["codex", "claude", "cursor"])

    }

    @Test func activitySourcesResolveLikeTheDesktopComposer() throws {
        let now = Date.now
        func ago(_ minutes: Double) -> String { now.addingTimeInterval(-minutes * 60).formatted(.iso8601) }
        let stats = try decode("""
        {"periods":{"today":{"clients":{"cursor":400},"clientCosts":{"cursor":1.5},"sessions":{
          "cursor:a":{"client":"cursor","lastUsedAt":"\(ago(1))","turnEnded":true}}}},
        "limits":{"providers":[
          {"provider":"claude","status":"ok","windows":[{"kind":"session","remainingPercent":90},{"kind":"weekly","remainingPercent":30}]},
          {"provider":"codex","accountKey":"a","status":"ok","windows":[{"kind":"weekly","remainingPercent":60}]},
          {"provider":"codex","accountKey":"b","status":"ok","windows":[{"kind":"weekly","remainingPercent":20}]},
          {"provider":"kiro","status":"ok","windows":[{"remainingPercent":70}]},
          {"provider":"cursor","status":"ok","windows":[{"kind":"billing","remainingPercent":95}]}]}}
        """)
        let snapshot = TokenMonitorSharedPayload.Snapshot.make(stats: stats, history: .empty, now: now)
        var preferences = TokenMonitorSharedPayload.Preferences.default
        preferences.liveLayout.compactLeading.source = .init(providerID: "kiro")
        preferences.liveLayout.mode = .custom
        preferences.liveLayout.compactTrailing.source = .init(accountKey: "a")
        let state = LiveActivityController.contentState(snapshot: snapshot, preferences: preferences, now: now)
        // Three ranked records, then the named provider, the named account and the recent tool.
        #expect(state.quotas.map { "\($0.providerID):\($0.accountKey ?? "")" }
            == ["codex:b", "claude:", "codex:a", "kiro:", "cursor:"])
        #expect(state.recent?.client == "cursor")
        #expect(state.recent?.today.tokens == 400)

        let context = ActivityContext(state: state, layout: LiveActivityLayout(), languageCode: "en", isStale: false, now: now)
        // Automatic lowest: the tightest primary window anywhere.
        #expect(context.reading(.init())?.quota.accountKey == "b")
        // Primary prefers the session window; secondary is the next one.
        #expect(context.reading(.init(providerID: "claude"))?.window.kind == "session")
        #expect(context.reading(.init(providerID: "claude", window: .secondary))?.window.kind == "weekly")
        #expect(context.reading(.init(window: .session))?.quota.providerID == "claude")
        // A named account wins over the provider's lowest one.
        #expect(context.reading(.init(providerID: "codex", accountKey: "a"))?.window.remainingPercent == 60)
        // Most recently used tool, and its own usage share.
        #expect(context.reading(.init(automatic: .recent))?.quota.providerID == "cursor")
        #expect(context.usage(.init(scope: .recent)).costUSD == 1.5)
        // A named provider without the window never becomes another provider.
        #expect(context.reading(.init(providerID: "kiro", window: .weekly)) == nil)
        // Used flips the reading.
        let used = try #require(context.reading(.init(providerID: "claude", value: .used)))
        #expect(context.valueText(used.window, used.value) == "10% used")
    }

    @Test func activitySourcesSelectRegionalAccountAndLocalizeItsReading() throws {
        let now = Date.now
        let stats = try decode("""
        {"limits":{"providers":[
          {"provider":"alibaba","accountKey":"a","region":"intl","windows":[{"kind":"weekly","remainingPercent":10}]},
          {"provider":"alibaba","accountKey":"a","region":"cn","windows":[{"kind":"weekly","remainingPercent":80}]}]}}
        """)
        let snapshot = TokenMonitorSharedPayload.Snapshot.make(stats: stats, history: .empty, now: now)
        let state = LiveActivityController.contentState(snapshot: snapshot, preferences: .default, now: now)
        let context = ActivityContext(state: state, layout: .init(), languageCode: "ja", isStale: false, now: now)
        let cn = try #require(context.reading(.init(providerID: "alibaba", accountKey: "a:cn")))
        #expect(cn.window.remainingPercent == 80)
        #expect(context.reading(.init(providerID: "alibaba", accountKey: "a"))?.window.remainingPercent == 10)
        #expect(context.valueText(cn.window) == "残り80%")
        #expect(context.resetLabel("3分") == "3分後にリセット")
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
        #expect(state.agents == .init(running: 3, clients: ["claude", "codex"]))
        #expect(state.usage.today.outputTPS == 25)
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

    @Test func activityQuotaExposesCreditsWindowsAsAmounts() throws {
        let now = Date.now
        let stats = try decode(#"{"limits":{"providers":[{"provider":"deepseek","status":"ok","balance":{"amount":20,"currency":"USD","monthSpend":80},"windows":[{"kind":"billing","metric":"credits"}]}]}}"#)
        let snapshot = TokenMonitorSharedPayload.Snapshot.make(stats: stats, history: .empty, now: now)
        let state = LiveActivityController.contentState(
            snapshot: snapshot,
            preferences: .default,
            now: now
        )
        #expect(state.quotas.first?.windows.first?.creditsAmount == 20)
        #expect(state.quotas.first?.windows.first?.creditsCurrency == "USD")
        #expect(state.quotas.first?.windows.first?.remainingPercent == 20)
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

    @Test func liveActivityQuotaMoneyKeepsTheProviderCurrency() {
        typealias State = TokenMonitorActivityAttributes.ContentState
        let wallet = State.Window(label: "Balance", creditsAmount: 20, creditsCurrency: "EUR")
        let state = State(updatedAt: .now, usage: .init(today: .init(costUSD: 1), month: .init()), quotas: [], agents: .none)
        let context = ActivityContext(state: state, layout: .init(), currencyCode: "HKD", languageCode: "en", isStale: false)
        #expect(context.percentText(wallet) == "€20.00")
        #expect(context.costText(state.usage.today) == "HK$7.80")
    }

    @Test func liveReadingUsesHealthyQuotaAndMarksExplicitStaleOrExpiredSources() {
        typealias State = TokenMonitorActivityAttributes.ContentState
        let now = Date.now
        func quota(_ id: String, _ percent: Double, stale: Bool = false, date: Date? = nil) -> State.Quota {
            .init(providerID: id, updatedAt: date ?? now, stale: stale,
                  windows: [.init(label: "Weekly", kind: "weekly", remainingPercent: percent)])
        }
        let state = State(updatedAt: now, usage: .init(today: .init(), month: .init()),
            quotas: [quota("codex", 40), quota("cursor", 5, stale: true),
                     quota("claude", 1, date: now.addingTimeInterval(-901))], agents: .none)
        let context = ActivityContext(state: state, layout: .init(), isStale: false, now: now)
        #expect(context.reading(.init())?.quota.providerID == "codex")
        let healthyStale = context.sourceIsStale(.init())
        let flaggedStale = context.sourceIsStale(.init(providerID: "cursor"))
        let expiredStale = context.sourceIsStale(.init(providerID: "claude"))
        #expect(healthyStale == false)
        #expect(flaggedStale)
        #expect(expiredStale)
    }

    @Test func explicitAccountsSurviveFillersAndLocalContentFitsActivityByteBudget() throws {
        let now = Date.now
        let providers = ["claude", "codex", "cursor", "kiro", "zai", "alibaba", "commandcode", "volcengine"]
        let limits = providers.enumerated().map { index, id in
            TokenMonitorSharedPayload.Limit(id: id, providerID: id, planLabel: String(repeating: "方案", count: 35), status: "ok", updatedAt: now,
                windows: ["session", "weekly", "billing"].map { kind in
                    .init(id: kind, label: kind, remainingPercent: Double(index + 50), amount: nil, currency: nil,
                          resetAt: now.addingTimeInterval(50000), windowMinutes: 10080, kind: kind)
                }, accountKey: String(repeating: "x", count: 63) + String(index))
        }
        let snapshot = TokenMonitorSharedPayload.Snapshot(updatedAt: now, today: .empty, month: .empty,
            allTime: .empty, limits: limits, activity: [])
        var preferences = TokenMonitorSharedPayload.Preferences.default
        preferences.liveLayout.compactLeading.source = .init(providerID: "volcengine", accountKey: limits.last?.accountKey)
        preferences.liveLayout.mode = .custom
        let state = LiveActivityController.contentState(snapshot: snapshot, preferences: preferences, now: now)
        #expect(state.quotas.contains { $0.accountKey == limits.last?.accountKey })
        #expect(try JSONEncoder().encode(state).count <= TokenMonitorActivityAttributes.ContentState.byteBudget)
        let selected = LiveActivityController.selectedLimits(limits, providerIDs: ["kiro", "zai"],
            accountKeys: [limits.last!.accountKey!], recentClient: "codex")
        #expect(selected.contains { $0.id == "volcengine" })
        var crowded = Array(limits.prefix(3))
        for provider in ["kiro", "zai"] {
            for index in 0..<4 {
                crowded.append(.init(id: "\(provider)-\(index)", providerID: provider, planLabel: nil,
                    status: "ok", updatedAt: now, windows: limits[3].windows, accountKey: "\(provider)-\(index)"))
            }
        }
        let explicit = LiveActivityController.selectedLimits(crowded, providerIDs: ["kiro", "zai"],
            accountKeys: ["kiro-3"], recentClient: nil)
        #expect(explicit.contains { $0.accountKey == "kiro-3" })
    }
}


extension SourceFreshnessTests {
    @Test func budgetRemovesOptionalPlansBeforeDroppingAnyReferencedAccount() throws {
        typealias State = TokenMonitorActivityAttributes.ContentState
        let date = Date(timeIntervalSince1970: 1_792_670_400.123)
        let quotas: [State.Quota] = (0..<5).map { index in
            .init(providerID: "codex", accountKey: String(repeating: "x", count: 63) + String(index),
                planLabel: String(repeating: "方案", count: 60), updatedAt: date, stale: false,
                windows: ["session", "weekly", "billing"].map { kind in
                    .init(label: kind, kind: kind, remainingPercent: 20.123, resetsAt: date.addingTimeInterval(10000), windowMinutes: 10080)
                })
        }
        let state = State(updatedAt: date, usage: .init(today: .init(tokens: 100, costUSD: 1), month: .init()),
                          quotas: quotas, agents: .none)
        let keys = quotas.compactMap(\.accountKey)
        try #require(try JSONEncoder().encode(state).count > State.byteBudget)
        let fitted = state.fittingBudget(providerIDs: [], accountKeys: keys)
        #expect(Set(fitted.quotas.compactMap(\.accountKey)) == Set(keys))
        #expect(fitted.quotas.allSatisfy { $0.planLabel == nil })
        #expect(try JSONEncoder().encode(fitted).count <= State.byteBudget)
    }
}
