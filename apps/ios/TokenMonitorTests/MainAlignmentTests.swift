import Foundation
import Testing
@testable import TokenMonitor

@MainActor
struct MainAlignmentTests {
    private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
        try JSONDecoder().decode(type, from: Data(json.utf8))
    }

    @Test func mixedSubscriptionCurrenciesAndWidgetPrecision() throws {
        let doc = try decode(SubscriptionDocument.self, #"{"version":1,"updatedAt":"","subscriptions":[{"id":"a","provider":"codex","currency":"EUR","amountMinor":8900},{"id":"b","provider":"claude","currency":"JPY","amountMinor":15800}]}"#)
        #expect(doc.monthlyTotalUSD(today: "2026-12-02") == 101)
        #expect(MetricFormatter.currencyFromUSD(1, currency: .krw) == "₩1,380")
        #expect(WidgetPresentation.currencyFromUSD(1, displayCode: "JPY", locale: Locale(identifier: "en_US")) == "JP¥158")
    }

    @Test func accountPresentationUsesProviderAndRegionalKeys() throws {
        let summary = try decode(LimitsSummary.self, #"{"providers":[{"provider":"alibaba","accountKey":"a","region":"cn","accountEmail":"first@example.com"},{"provider":"alibaba","accountKey":"a","region":"intl","accountEmail":"first@example.com"}]}"#)
        let document = try decode(AccountPresentationDocument.self, #"{"revision":2,"value":{"alibaba":{"labels":{"a:intl":"Work","a:cn":""},"order":["a:intl","a:cn"]}}}"#)
        let rows = try #require(document.apply(to: summary)?.providers)
        #expect(Set(rows.map(\.id)).count == 2)
        #expect(rows.map(\.region) == ["intl", "cn"])
        #expect(rows.map(\.accountTitle) == ["Work", "first@example.com"])
    }

    @Test func rotatedAccountLabelsRespectCanonicalOwnership() throws {
        let summary = try decode(LimitsSummary.self, #"{"providers":[{"provider":"codex","accountKey":"a","accountKeyAliases":["b","old","unique"]},{"provider":"codex","accountKey":"b","accountKeyAliases":["old"]}]}"#)
        let document = try decode(AccountPresentationDocument.self, #"{"revision":3,"value":{"codex":{"labels":{"old":"Ambiguous","unique":"Personal","b":"Work"}}}}"#)
        let rows = try #require(document.apply(to: summary)?.providers)
        #expect(rows.map(\.presentationLabel) == ["Personal", "Work"])
    }

    @Test func invalidHubSchemesDoNotBecomeHosts() {
        for text in ["https:/hub.example.com", "http:example.org"] {
            #expect(HubConfiguration.make(urlText: text, secret: "") == nil)
        }
        #expect(HubConfiguration.make(urlText: "localhost:17321", secret: "")?.baseURL.host == "localhost")
    }

    @Test func fixedRangeKeepsDuplicatedParentsAndChildrenTogetherBySource() throws {
        let period = try decode(UsagePeriod.self, #"{"sessions":{"claude:p":{"client":"claude","sessionId":"p","totalTokens":20},"claude:c":{"client":"claude","sessionId":"c","parentSessionId":"p","totalTokens":3}}}"#)
        let aggregate = UsagePeriod.aggregateFixedRange(["A": period, "B": period])
        let rows = SessionListEntry.rows(aggregate.sessions ?? [:], now: .now)
        #expect(rows.count == 2)
        #expect(rows.allSatisfy { $0.members.count == 2 && $0.subagentCount == 1 && $0.tokens == 23 })
    }

    @Test func widgetSnapshotPreservesPartialPricing() throws {
        let stats = try decode(HubStats.self, #"{"periods":{"today":{"totalTokens":100,"costUsd":0,"unpricedTokens":100}}}"#)
        let snapshot = TokenMonitorSharedPayload.Snapshot.make(stats: stats, history: .empty)
        let cached = try JSONDecoder().decode(TokenMonitorSharedPayload.Snapshot.self, from: JSONEncoder().encode(snapshot))
        #expect(cached.today.unpricedTokens == 100)
        let locale = Locale(identifier: "en_US")
        #expect(WidgetPresentation.usageCost(0, unpricedTokens: 100, displayCode: "USD", locale: locale) == "—")
        #expect(WidgetPresentation.usageCost(1, unpricedTokens: 50, displayCode: "USD", locale: locale).hasSuffix(" + ?"))
    }

    @Test func reportedAntigravityActivityExpiresWithoutChangingUsage() throws {
        let now = try #require(Date.hubTimestamp(from: "2026-12-02T12:00:00Z"))
        let stats = try decode(HubStats.self, """
        {"periods":{"today":{"totalTokens":42,"sessions":{"antigravity:demo":{
          "client":"antigravity","sessionId":"demo","totalTokens":42,"lastUsedAt":"2026-12-02T10:00:00Z",
          "liveActivity":{"state":"running","observedAt":"2026-12-02T12:00:00Z"}
        }}}}}
        """)
        let session = try #require(stats.period(.today).sessions?["antigravity:demo"])
        #expect(stats.period(.today).totalTokens == 42)
        #expect(session.activityState(at: now) == .running)
        #expect(session.activityState(at: now.addingTimeInterval(30)) == .idle)
        #expect(TokenMonitorSharedPayload.Snapshot.make(stats: stats, history: .empty, now: now).agents?.running == 1)
    }

    @Test func fixedRangesUseDeviceCalendarAndSeparateTotalsFromDetails() throws {
        let now = try #require(Date.hubTimestamp(from: "2026-11-29T23:30:00Z"))
        let hk = try #require(TimeZone(identifier: "Asia/Hong_Kong"))
        #expect(UsagePeriodKey.week.window(now: now, zone: hk)?.start == "2026-11-30")
        #expect(UsagePeriodKey.yesterday.window(now: now, zone: hk)?.end == "2026-11-29")
        #expect(UsagePeriodKey.last30.window(now: now, zone: hk)?.start == "2026-11-01")
        let period = try decode(UsagePeriod.self, #"{"totalTokens":20,"clients":{"codex":20},"costUsd":1,"sessionDetailsOmitted":3}"#)
        let aggregate = UsagePeriod.aggregateFixedRange(["a": period, "b": period])
        #expect(aggregate.totalTokens == 40)
        #expect(aggregate.clients?["codex"] == 40)
        #expect(aggregate.sessionDetailsOmitted == 6)
        #expect(UsagePeriod.aggregateFixedRange([:]).totalTokens == nil)
    }

    @Test func overviewCountsPreserveNativeDefaultsAndIndependentEdits() {
        let name = "MainAlignment-\(UUID())"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        let preferences = AppPreferences(defaults: defaults, snapshotStore: .init(fileURL: nil))
        #expect(preferences.homeCount("tool") == 3)
        #expect(preferences.homeCount("device") == 4)
        preferences.setHomeCount(50, for: "model")
        preferences.setHomeCount(0, for: "session")
        let reloaded = AppPreferences(defaults: defaults, snapshotStore: .init(fileURL: nil))
        #expect(reloaded.homeCount("model") == 50)
        #expect(reloaded.homeCount("session") == 1)
        #expect(reloaded.homeCount("tool") == 3)
        reloaded.setHomeCount(99, for: "device")
        #expect(reloaded.homeCount("device") == 50)
    }

    @Test func activeAndWaitingSessionsSurvivePreviewCount() throws {
        let now = Date(timeIntervalSince1970: 1_000)
        let sessions = try decode([String: SessionUsage].self, #"{"quiet":{"client":"codex","totalTokens":5,"lastUsedAt":"1970-01-01T00:16:39Z","turnEnded":true},"waiting":{"client":"codex","totalTokens":5,"lastUsedAt":"1970-01-01T00:16:38Z","waitingForInput":true},"running":{"client":"claude","totalTokens":5,"lastUsedAt":"1970-01-01T00:16:37Z"},"old":{"client":"codex","totalTokens":5,"lastUsedAt":"1970-01-01T00:00:00Z"}}"#)
        let rows = SessionPreviewPresentation.make(SessionListEntry.rows(sessions, now: now), now: now, limit: 1).rows
        #expect(Set(rows.map(\.id)) == ["running", "waiting"])
    }

    @Test func spendPeriodsKeepZeroAndSkipUnknownValues() throws {
        let balance = try decode(ProviderBalance.self, #"{"todaySpend":0,"weekSpend":null,"monthSpend":12.5,"allTimeSpend":90,"currency":"CNY"}"#)
        #expect(balance.spendEntries.map(\.label) == ["Today", "Month", "All time"])
        #expect(balance.spendEntries.first?.amount == 0)
        #expect(balance.currency == "CNY")
    }

    private func snapshot(_ a: (Int, Int), _ b: (Int, Int), models: Bool = true, unknownDevice: Bool = false) throws -> HubStats {
        let attribution = models ? #", "modelThroughput":{"a":{"timedTokens":\#(a.0),"timedOutputTokens":\#(a.0),"timedDurationMs":\#(a.1)},"b":{"timedTokens":\#(b.0),"timedOutputTokens":\#(b.0),"timedDurationMs":\#(b.1)}}"# : ""
        let unknown = unknownDevice ? #",{"deviceId":"legacy","stale":false,"periods":{"today":{}}}"# : ""
        return try decode(HubStats.self, #"{"devices":[{"deviceId":"mac","displayName":"Mac","stale":false,"periods":{"today":{"timedTokens":\#(a.0+b.0),"timedOutputTokens":\#(a.0+b.0),"timedDurationMs":\#(a.1+b.1)\#(attribution)}}}\#(unknown)]}"#)
    }

    @Test func rateHistoryOnlyRecordsFreshSamplesAndResetsWithTheSource() throws {
        var tracker = LiveTokenRateTracker()
        let start = Date(timeIntervalSince1970: 1_000)
        func observe(_ count: Int, _ seconds: Double) throws {
            tracker.observe(try snapshot((count * count, count * 1_000), (0, 0)),
                            at: start.addingTimeInterval(seconds))
        }
        try observe(0, 0)
        try observe(1, 1)
        try observe(2, 1.5)
        try observe(2, 2)
        #expect(tracker.history.map(\.rate) == [1, 3])
        try observe(3, 4)
        #expect(tracker.reading(at: start.addingTimeInterval(15))?.isIdle == true)
        #expect(tracker.history.map(\.rate) == [1, 3, 5])
        try observe(4, 302)
        #expect(tracker.history.map(\.rate) == [5, 7])
        try observe(0, 303)
        #expect(tracker.history.isEmpty)
        try observe(1, 304)
        #expect(tracker.history.count == 1)
        tracker.reset()
        #expect(tracker.history.isEmpty)
        #expect(tracker.reading(at: start.addingTimeInterval(305)) == nil)
    }

    @Test func measuredZeroAndExpiredRateHaveDifferentPresentations() throws {
        var tracker = LiveTokenRateTracker()
        let start = Date(timeIntervalSince1970: 1_000)
        tracker.observe(try snapshot((100, 1_000), (0, 0)), at: start)
        tracker.observe(try snapshot((100, 2_000), (0, 0)), at: start.addingTimeInterval(1))
        let sample = tracker.reading(at: start.addingTimeInterval(1))
        let zero = try #require(sample)
        #expect(!zero.isIdle)
        #expect(LiveSpeedLabel.text(for: zero.tokensPerSecond) == "0")
        #expect(LiveSpeedLabel.text(for: 0.01) == "<0.1")
        #expect(tracker.reading(at: start.addingTimeInterval(9))?.isIdle == true)
        let expired = start.addingTimeInterval(181)
        #expect(tracker.reading(at: expired) == nil)
        let plot = RatePlot(history: tracker.history, now: expired)
        #expect(plot.vertices.map(\.position) == [CGPoint(x: 1, y: 1)])
        #expect(RatePlot(history: tracker.history, now: start.addingTimeInterval(302)).vertices.isEmpty)
    }

    @Test func ratePlotKeepsTheLatestSixtySamplesAndAnchorsAtTheLastReading() throws {
        var tracker = LiveTokenRateTracker()
        let start = Date(timeIntervalSince1970: 1_000)
        for i in 0...61 {
            tracker.observe(try snapshot((100 * i, i * 1000), (0, 0)), at: start.addingTimeInterval(Double(i)))
        }
        #expect(tracker.history.count == 60)
        #expect(tracker.history.first?.at == start.addingTimeInterval(2))
        let plot = RatePlot(history: tracker.history, now: start.addingTimeInterval(61))
        #expect(plot == RatePlot(history: tracker.history, now: start.addingTimeInterval(100)))
        #expect(plot.vertices.last?.position == CGPoint(x: 1, y: 0))
        let x = try #require(plot.vertices.first?.position.x)
        #expect(abs(x - 1.0 / 60) < 0.0001)
    }

    @Test func rateTransitionFollowsTimestampsAcrossExpiryAndInterruptions() throws {
        let start = Date(timeIntervalSince1970: 1_000)
        func plot(_ indices: ClosedRange<Int>) -> RatePlot {
            RatePlot(history: indices.map { .init(at: start.addingTimeInterval(Double($0)), rate: Double($0)) },
                     now: start.addingTimeInterval(10))
        }
        let first = plot(1...3), second = plot(2...4)
        let motion = try #require(RatePlot.Transition(from: first.vertices, to: second.vertices, start: start))
        #expect(motion.advances)
        #expect(motion.frame(0).last?.position == first.vertices.last?.position)
        #expect(motion.frame(1).first?.position == second.vertices.first?.position)
        let middle = motion.frame(motion.progress(at: start.addingTimeInterval(0.25)))
        let resumed = try #require(RatePlot.Transition(from: middle, to: plot(3...5).vertices, start: start))
        #expect(Array(resumed.frame(0).prefix(middle.count)) == middle)
        #expect(RatePlot.Transition(from: first.vertices, to: plot(6...7).vertices, start: start) == nil)
    }

    @Test func concurrentModelRatesRetainSamplesAndWeightDeviceHeadline() throws {
        var tracker = LiveTokenRateTracker()
        let start = Date(timeIntervalSince1970: 1_000)
        tracker.observe(try snapshot((100, 1_000), (100, 1_000)), at: start)
        #expect(tracker.reading(at: start) == nil)
        tracker.observe(try snapshot((200, 2_000), (100, 1_000)), at: start.addingTimeInterval(1))
        tracker.observe(try snapshot((200, 2_000), (400, 3_000)), at: start.addingTimeInterval(2))
        let current = tracker.reading(at: start.addingTimeInterval(2))
        let reading = try #require(current)
        #expect(abs(reading.tokensPerSecond - 400.0 / 3) < 0.0001)
        #expect(reading.devices.first?.models.map(\.tokensPerSecond) == [100, 150])
        #expect(tracker.reading(at: start.addingTimeInterval(9.5))?.devices.first?.models.map(\.id) == ["b"])
        #expect(tracker.reading(at: start.addingTimeInterval(11))?.isIdle == true)
        #expect(tracker.reading(at: start.addingTimeInterval(11))?.tokensPerSecond == 150)
        #expect(tracker.reading(at: start.addingTimeInterval(183)) == nil)
        tracker.observe(try snapshot((0, 0), (0, 0)), at: start.addingTimeInterval(184))
        #expect(tracker.reading(at: start.addingTimeInterval(184)) == nil)
    }

    @Test func canonicalModelIdentityPrecedesLatestSampleSelection() throws {
        var tracker = LiveTokenRateTracker()
        let aliases = ModelAliasSettings(modelAliases: ["a": "Shared", "b": "Shared"])
        let start = Date(timeIntervalSince1970: 1_000)
        tracker.observe(try snapshot((100, 1_000), (100, 1_000)), aliases: aliases, at: start)
        tracker.observe(try snapshot((200, 2_000), (100, 1_000)), aliases: aliases, at: start.addingTimeInterval(1))
        tracker.observe(try snapshot((200, 2_000), (400, 3_000)), aliases: aliases, at: start.addingTimeInterval(2))
        let current = tracker.reading(at: start.addingTimeInterval(2))
        let reading = try #require(current)
        #expect(reading.tokensPerSecond == 150)
        #expect(reading.devices.first?.models.map(\.id) == ["Shared"])
        #expect(reading.devices.first?.models.first?.tokensPerSecond == 150)
    }

    @Test func unknownDeviceDoesNotEraseAnotherDevicesIdleReading() throws {
        var tracker = LiveTokenRateTracker()
        let start = Date(timeIntervalSince1970: 1_000)
        tracker.observe(try snapshot((100, 1_000), (100, 1_000), unknownDevice: true), at: start)
        tracker.observe(try snapshot((200, 2_000), (100, 1_000), unknownDevice: true), at: start.addingTimeInterval(1))
        #expect(tracker.reading(at: start.addingTimeInterval(10))?.tokensPerSecond == 100)
        tracker.observe(try snapshot((200, 2_000), (100, 1_000), unknownDevice: true), at: start.addingTimeInterval(11))
        #expect(tracker.reading(at: start.addingTimeInterval(11))?.tokensPerSecond == 100)
        #expect(tracker.reading(at: start.addingTimeInterval(11))?.isIdle == true)
    }

    @Test func billingKeysUseGregorianFieldsInLocalZoneForEverySystemCalendar() throws {
        let date = try #require(Date.hubTimestamp(from: "2026-10-22T00:30:00Z"))
        for identifier in [Calendar.Identifier.gregorian, .buddhist, .japanese, .islamic] {
            var calendar = Calendar(identifier: identifier)
            calendar.timeZone = try #require(TimeZone(identifier: "America/Los_Angeles"))
            let today = BillingDay.string(from: date, in: calendar.timeZone)
            #expect(today == "2026-10-21")
            let record = try decode(SharedSubscription.self, #"{"id":"topup","provider":"codex","kind":"topup","currency":"USD","topUps":[{"id":"1","date":"2026-10-01","amountMinor":5000}]}"#)
            #expect(record.monthlyAmountUSD(today: today) == 50)
        }
    }

    @Test func unavailableOrConflictingModelAttributionFallsBackWithoutDoubleCounting() throws {
        var tracker = LiveTokenRateTracker()
        let start = Date(timeIntervalSince1970: 1_000)
        tracker.observe(try snapshot((100, 1_000), (100, 1_000)), at: start)
        tracker.observe(try snapshot((200, 2_000), (100, 1_000)), at: start.addingTimeInterval(1))
        tracker.observe(try snapshot((200, 2_000), (400, 3_000), models: false), at: start.addingTimeInterval(2))
        #expect(tracker.reading(at: start.addingTimeInterval(2))?.tokensPerSecond == 150)
        #expect(tracker.reading(at: start.addingTimeInterval(2))?.devices.isEmpty == true)
        tracker.observe(try snapshot((400, 4_000), (400, 3_000)), at: start.addingTimeInterval(3))
        #expect(tracker.reading(at: start.addingTimeInterval(3))?.tokensPerSecond == 100)
        #expect(tracker.reading(at: start.addingTimeInterval(3))?.devices.isEmpty == true)
    }

    @Test func subscriptionsUseOriginalBillingAnchorAndCalendarMonthTopups() throws {
        let plan = try decode(SharedSubscription.self, #"{"id":"a","provider":"codex","kind":"subscription","currency":"USD","amountMinor":2000,"interval":"month","startDate":"2026-01-31","autoRenew":true}"#)
        #expect(plan.nextRenewal(today: "2026-02-01") == "2026-02-28")
        #expect(plan.nextRenewal(today: "2026-03-01") == "2026-03-31")
        #expect(plan.monthlyAmountUSD(today: "2026-10-22") == 20)
        let cancelled = try decode(SharedSubscription.self, #"{"id":"a","provider":"codex","currency":"USD","amountMinor":2000,"startDate":"2026-01-31","autoRenew":false}"#)
        #expect(cancelled.coverageStop == "2026-02-28")
        #expect(cancelled.monthlyAmountUSD(today: "2026-02-28") == 0)
        #expect(cancelled.nextRenewal(today: "2026-02-01") == nil)
        let ledger = try decode(SharedSubscription.self, #"{"id":"b","provider":"newapi","kind":"topup","currency":"HKD","topUps":[{"id":"1","date":"2026-10-01","amountMinor":7800},{"id":"2","date":"2026-09-30","amountMinor":7800}]}"#)
        #expect(ledger.monthlyAmountUSD(today: "2026-10-22") == 10)
        #expect(BillingDay.valid("2026-02-30") == nil)
        #expect(BillingDay.valid("2026-2-3") == nil)
    }

    @Test func sharedSubscriptionsRejectLateDestinationAndRefreshOnVersion() async throws {
        let client = AlignmentSubscriptionClient()
        let state = SubscriptionStore(client: client)
        let a = HubConfiguration(baseURL: URL(string: "https://a.example")!, secret: "a")
        let b = HubConfiguration(baseURL: URL(string: "https://b.example")!, secret: "b")
        state.configure(a); state.observe(revision: "1")
        try #require(await coreEventually { await client.count == 1 })
        state.configure(b); state.observe(revision: "2")
        try #require(await coreEventually { await client.count == 2 })
        await client.complete(0, revision: "1")
        await client.complete(1, revision: "2")
        try #require(await coreEventually { state.document?.updatedAt == "2" })
        state.observe(revision: nil); state.observe(revision: "1")
        #expect(await client.count == 2)
        state.observe(revision: "3")
        try #require(await coreEventually { await client.count == 3 })
        #expect(state.isStale)
        await client.complete(2, revision: "3")
        try #require(await coreEventually { state.document?.updatedAt == "3" })
        #expect(!state.isStale)
        state.configure(nil)
        #expect(state.document == nil)
    }
    @Test func manualRefreshWaitsForSupersedingSubscriptionRevision() async throws {
        let client = AlignmentSubscriptionClient()
        let store = SubscriptionStore(client: client)
        store.configure(HubConfiguration(baseURL: URL(string: "https://fixture.example")!, secret: ""))
        var finished = false
        let refresh = Task {
            await store.refresh()
            finished = true
        }
        try #require(await coreEventually { await client.count == 1 })
        store.observe(revision: "2")
        try #require(await coreEventually { await client.count == 2 })
        await client.complete(0, revision: "1")
        try await Task.sleep(for: .milliseconds(50))
        #expect(!finished)
        await client.complete(1, revision: "2")
        await refresh.value
        #expect(store.document?.updatedAt == "2")
    }

    @Test func subscriptionReadFailuresKeepLastDocumentAndBoundRetry() async throws {
        let client = AlignmentSubscriptionClient()
        let state = SubscriptionStore(client: client)
        let config = HubConfiguration(baseURL: URL(string: "https://fixture.example")!, secret: "fixture")
        state.configure(config); state.observe(revision: "2")
        try #require(await coreEventually { await client.count == 1 })
        await client.complete(0, revision: "2")
        try #require(await coreEventually { state.document?.updatedAt == "2" })
        state.observe(revision: "3")
        for index in 1...3 {
            try #require(await coreEventually { await client.count == index + 1 })
            await client.complete(index, revision: "1")
        }
        try #require(await coreEventually { state.errorMessage != nil })
        #expect(state.document?.updatedAt == "2")
        #expect(state.isStale)
        state.observe(revision: "3")
        #expect(await client.count == 4)
        state.configure(nil)
    }

}

private actor AlignmentSubscriptionClient: HubDataClient {
    private var pending: [CheckedContinuation<SubscriptionDocument?, any Error>] = []
    var count: Int { pending.count }
    func fetchSubscriptions(configuration: HubConfiguration) async throws -> SubscriptionDocument? {
        try await withCheckedThrowingContinuation { pending.append($0) }
    }
    func complete(_ index: Int, revision: String) {
        pending[index].resume(returning: .init(version: 1, updatedAt: revision, subscriptions: []))
    }
    func fetchStats(configuration: HubConfiguration) async throws -> HubStats { throw HubClientError.streamEnded }
    func fetchHistory(configuration: HubConfiguration) async throws -> UsageHistory { .empty }
    func statsStream(configuration: HubConfiguration) async -> AsyncThrowingStream<HubStats, any Error> {
        AsyncThrowingStream { $0.finish() }
    }
}

extension MainAlignmentTests {
    @Test func rangePagesPreserveTotalsWhenDetailsAreUnavailable() async throws {
        let options = URLSessionConfiguration.ephemeral
        options.protocolClasses = [RangeFixtureProtocol.self]
        let client = HubClient(session: URLSession(configuration: options))
        let device = try decode(DeviceSnapshot.self, #"{"deviceId":"a/b","displayName":"Studio","periodWindows":{"timeZone":"Asia/Hong_Kong","today":{"key":"2026-12-02","endsAt":"2026-12-02T16:00:00Z"}}}"#)
        let now = try #require(Date.hubTimestamp(from: "2026-12-02T10:00:00Z"))
        for missing in [false, true] {
            let host = missing ? "missing.test" : "ok.test"
            let config = try #require(HubConfiguration.make(urlText: "https://\(host)", secret: "sample"))
            let usage = try await client.fetchFixedRange(.yesterday, device: device, revision: "v1", now: now, configuration: config)
            #expect(usage.totalTokens == 42)
            if missing {
                #expect(usage.sessionDetailsOmitted == 1)
                #expect(usage.sessions == nil)
            } else {
                #expect(usage.sessions?["codex:s"]?.sourceDeviceName == "Studio")
            }
        }
    }

    @Test func oldHubHistoryUsesLiveTodayOnlyOnceAndKeepsDetailUnknown() throws {
        let now = try #require(Date.hubTimestamp(from: "2026-12-02T10:00:00Z"))
        var device = try decode(DeviceSnapshot.self, #"{"historyAvailable":true,"history":{"daily":[{"date":"2026-12-01","tokens":5,"cost":1},{"date":"2026-12-02","tokens":3,"cost":1}]},"periods":{"today":{"totalTokens":7,"costUsd":2}},"periodWindows":{"timeZone":"Asia/Hong_Kong","today":{"key":"2026-12-02","endsAt":"2026-12-02T16:00:00Z"}}}"#)
        let period = device.historyRange(.week, now: now)
        #expect(period?.totalTokens == 12)
        #expect(period?.costUsd == 3)
        #expect(period?.historyOnlyDetails == true)
        device.historyAvailable = false
        #expect(device.historyRange(.week, now: now) == nil)
    }
}

nonisolated private final class RangeFixtureProtocol: URLProtocol, @unchecked Sendable {
    static let projectRevision = "c0a548f851d2c6d253dbad6b77a8aef9868671210b096160c592bc4cac0796c9"
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        guard let url = request.url else { return }
        let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let authorized = request.value(forHTTPHeaderField: "Authorization") == "Bearer sample"
            && url.path == "/api/fixed-ranges" && query.contains(URLQueryItem(name: "deviceId", value: "a/b"))
        if url.path == "/api/all-time-projects" {
            let rows = #"[["x",{"label":"A","tokens":4,"clients":{"codex":4}}]]"#
            let revision = url.host == "corrupt.test" ? String(repeating: "0", count: 64) : Self.projectRevision
            let isPage = query.contains(URLQueryItem(name: "page", value: "0"))
            let body = isPage ? "{\"rows\":\(rows)}" : "{\"revision\":\"\(revision)\",\"pageCount\":1}"
            let allowed = request.value(forHTTPHeaderField: "Authorization") == "Bearer sample"
                && query.contains(URLQueryItem(name: "deviceId", value: "a/b"))
                && (!isPage || query.contains(URLQueryItem(name: "revision", value: revision)))
            let response = HTTPURLResponse(url: url, statusCode: allowed ? 200 : 403, httpVersion: nil, headerFields: nil)!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data(body.utf8))
            client?.urlProtocolDidFinishLoading(self)
            return
        }
        if url.host == "daily.test" {
            let daily = query.contains(URLQueryItem(name: "daily", value: "1"))
            let body: String
            if !daily {
                body = #"{"revision":"v1","ranges":{}}"#
            } else if query.contains(URLQueryItem(name: "page", value: "0")) {
                body = #"{"rows":[["2026-12-01","sessions","codex:s",{"client":"codex","totalTokens":42}]]}"#
            } else {
                body = #"{"revision":"v1","ranges":{"2026-12-01":{"start":"2026-12-01","end":"2026-12-01","firstPage":0,"pageCount":1,"sessions":1,"totals":{"totalTokens":42}}}}"#
            }
            let response = HTTPURLResponse(url: url, statusCode: authorized ? 200 : 403, httpVersion: nil, headerFields: nil)!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data(body.utf8))
            client?.urlProtocolDidFinishLoading(self)
            return
        }
        let isPage = query.contains(URLQueryItem(name: "page", value: "0"))
        let validPage = url.host == "ok.test" && query.contains(URLQueryItem(name: "revision", value: "v1"))
        let status = authorized && (!isPage || validPage) ? 200 : 404
        let body = isPage
            ? #"{"rows":[["yesterday","sessions","codex:s",{"client":"codex","totalTokens":42}]]}"#
            : #"{"revision":"v1","ranges":{"yesterday":{"start":"2026-12-01","end":"2026-12-01","firstPage":0,"pageCount":1,"sessions":1,"totals":{"totalTokens":42}}}}"#
        let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}

extension MainAlignmentTests {
    @Test func savedHubsKeepCredentialsScopedByURL() throws {
        let suite = "HubProfiles-\(UUID())"
        let defaults = try #require(UserDefaults(suiteName: suite))
        let keychain = MemoryHubSecret()
        let first = "https://home.example"
        let second = "https://work.example"
        defer { defaults.removePersistentDomain(forName: suite) }
        let settings = ConnectionSettings(defaults: defaults, keychain: keychain)
        #expect(settings.configuration == nil)
        settings.editURL(first)
        settings.secret = "home-fixture"
        #expect(settings.save()?.secret == "home-fixture")
        #expect(keychain.load() == nil)
        #expect(settings.configuration?.secret == "home-fixture")
        settings.addHub()
        #expect(settings.secret.isEmpty)
        #expect(settings.configuration?.baseURL.absoluteString == first)
        settings.editURL(second)
        settings.secret = "work-fixture"
        #expect(settings.save()?.secret == "work-fixture")
        let reopened = ConnectionSettings(defaults: defaults, keychain: keychain)
        #expect(reopened.savedURLs == [first, second])
        #expect(reopened.configuration?.secret == "work-fixture")
        #expect(reopened.select(first)?.secret == "home-fixture")
        #expect(reopened.select(second)?.secret == "work-fixture")
        reopened.editURL(first)
        #expect(reopened.secret.isEmpty)
        #expect(reopened.configuration?.secret == "work-fixture")
    }

    @Test func projectsMergeToolAndPartialModelAttribution() throws {
        let a = try decode(UsagePeriod.self, #"{"projects":{"sample":{"label":"Sample","tokens":4,"clients":{"codex":4},"models":{"a":4}}}}"#)
        let b = try decode(UsagePeriod.self, #"{"projects":{"sample":{"label":"Sample","tokens":3,"clients":{"claude":3}}}}"#)
        let project = try #require(UsagePeriod.aggregateFixedRange(["a":a, "b":b]).projects?["sample"])
        #expect(project.tokens == 7)
        #expect(project.clients == ["claude":3, "codex":4])
        #expect(project.models == ["a":4])
        #expect(ClientPresentation.assetName(for: "junie") == "vendor-junie")
        #expect(ClientPresentation.displayName(for: "opencodereview") == "OpenCodeReview")
    }
}

private final class MemoryHubSecret: HubSecretStore {
    private var value: String?
    private var entries: [String: MemoryHubSecret] = [:]
    func load() -> String? { value }
    func save(_ value: String) { self.value = value }
    func delete() { value = nil }
    func scoped(to url: String) -> any HubSecretStore {
        if let entry = entries[url] { return entry }
        let entry = MemoryHubSecret()
        entries[url] = entry
        return entry
    }
}


extension MainAlignmentTests {
    @Test func dailyPagesRecoverInlineOmissionsAndYesterdayAfterMidnight() async throws {
        let options = URLSessionConfiguration.ephemeral
        options.protocolClasses = [RangeFixtureProtocol.self]
        let client = HubClient(session: URLSession(configuration: options))
        let config = try #require(HubConfiguration.make(urlText: "https://daily.test", secret: "sample"))
        let stats = try decode(HubStats.self, #"{"sessionDetailsOmitted":{"today":1,"month":1},"devices":[{"deviceId":"a/b","sessionDetailsOmitted":{"today":1,"month":1},"periodWindows":{"timeZone":"Asia/Hong_Kong","today":{"key":"2026-12-01","endsAt":"2026-12-01T16:00:00Z"}}}]}"#)
        let device = try #require(stats.devices?.first)
        #expect(stats.sessionDetailsOmitted == device.sessionDetailsOmitted)
        for (period, timestamp) in [(UsagePeriodKey.today,"2026-12-01T12:00:00Z"), (.month,"2026-12-02T12:00:00Z"), (.yesterday,"2026-12-02T12:00:00Z")] {
            let now = try #require(Date.hubTimestamp(from: timestamp))
            let result = try await client.fetchFixedRange(period, device: device, revision: "v1", now: now, configuration: config)
            #expect(result.sessions?["codex:s"]?.totalTokens == 42)
            #expect(result.totalTokens == 42)
        }
    }

    @Test func lifetimeProjectPagesRequireTheAdvertisedDigest() async throws {
        let options = URLSessionConfiguration.ephemeral
        options.protocolClasses = [RangeFixtureProtocol.self]
        let client = HubClient(session: URLSession(configuration: options))
        let valid = try #require(HubConfiguration.make(urlText: "https://ok.test", secret: "sample"))
        let rows = try await client.fetchProjectPages(device: "a/b", revision: RangeFixtureProtocol.projectRevision, configuration: valid)
        #expect(rows["x"]?.tokens == 4)
        let corrupt = try #require(HubConfiguration.make(urlText: "https://corrupt.test", secret: "sample"))
        await #expect(throws: HubClientError.self) {
            try await client.fetchProjectPages(device: "a/b", revision: String(repeating: "0", count: 64), configuration: corrupt)
        }
    }
}
