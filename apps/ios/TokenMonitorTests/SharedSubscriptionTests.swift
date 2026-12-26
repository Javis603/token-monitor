import Foundation
import Testing
@testable import TokenMonitor

/// Expected values come from running src/shared/subscriptionDisplay.js on the
/// same records.
@MainActor
struct SharedSubscriptionTests {
    private func record(_ json: String) throws -> SharedSubscription {
        try JSONDecoder().decode(SharedSubscription.self, from: Data(json.utf8))
    }

    private func plan(_ fields: String, amount: Int = 2000, interval: String = "month") -> String {
        #"{"currency":"USD","interval":"\#(interval)","intervalCount":1,"amountMinor":\#(amount),\#(fields)}"#
    }

    @Test(arguments: [
        ("2026-10-02", "Pro", "2026-10-10", 20.0),
        ("2026-10-22", "Max", "2026-11-10", 100.0),
        ("2026-11-20", "Max", "2026-12-10", 100.0)
    ])
    func planSwitchCarriesTheRenewalAcross(today: String, name: String, renewal: String, usd: Double) throws {
        let value = try record(#"{"id":"a","provider":"claude","currency":"USD","periods":["#
            + plan(#""planName":"Pro","startDate":"2026-01-10","endDate":"2026-10-10","autoRenew":true"#) + ","
            + plan(#""planName":"Max","startDate":"2026-10-10","autoRenew":true"#, amount: 10_000) + "]}")
        #expect(value.displayPlan(on: today)?.planName == name)
        #expect(value.nextRenewal(today: today) == renewal)
        #expect(value.monthlyAmountUSD(today: today) == usd)
        #expect(value.coverageStop == nil)
    }

    @Test func previewUsesTheEarliestUpcomingRenewalAndSkipsCancelledPlans() throws {
        let records = try [
            record(#"{"id":"a","provider":"codex","currency":"USD","amountMinor":2000,"startDate":"2026-09-25","autoRenew":true}"#),
            record(#"{"id":"b","provider":"claude","currency":"USD","amountMinor":2000,"startDate":"2026-09-11","autoRenew":false}"#),
            record(#"{"id":"c","provider":"codex","currency":"USD","amountMinor":1000,"startDate":"2026-09-12","autoRenew":true}"#)
        ]
        let document = SubscriptionDocument(version: 2, updatedAt: "", subscriptions: records)
        let next = try #require(document.nextRenewal(today: "2026-10-10"))
        #expect(next.date == "2026-10-12")
        #expect(next.record.id == "c")
        #expect(document.monthlyTotalUSD(today: "2026-10-10") == 50)
    }

    @Test func movedRenewalBecomesTheAnchor() throws {
        let value = try record(#"{"id":"a","provider":"claude","currency":"USD","periods":["#
            + plan(#""startDate":"2026-08-31","nextRenewalOverride":"2026-10-03","autoRenew":true"#) + "]}")
        #expect(value.nextRenewal(today: "2026-10-02") == "2026-10-03")
        #expect(value.nextRenewal(today: "2026-10-22") == "2026-11-03")
        #expect(value.nextRenewal(today: "2026-11-20") == "2026-12-03")
    }

    @Test func customServiceKeepsItsNameAndYearlyPrice() throws {
        let value = try record(#"{"id":"a","provider":"custom","customName":"GPU","currency":"USD","periods":["#
            + plan(#""startDate":"2024-02-29","autoRenew":true"#, amount: 24_000, interval: "year") + "]}")
        #expect(value.displayName == "GPU")
        #expect(value.monthlyAmountUSD(today: "2026-10-22") == 20)
        #expect(value.nextRenewal(today: "2026-10-22") == "2027-02-28")
    }

    @Test func cancelledPlanEndsAfterItsPaidMonth() throws {
        let value = try record(#"{"id":"a","provider":"codex","currency":"USD","periods":["#
            + plan(#""startDate":"2026-10-05","autoRenew":false"#) + "]}")
        #expect(value.coverageStop == "2026-11-05")
        #expect(value.nextRenewal(today: "2026-10-22") == nil)
        #expect(value.activePlan(on: "2026-11-05") == nil)
    }

    /// The Hub has served version 2 since plan history; version 1 still loads.
    @Test(arguments: [(1, true), (2, true), (3, false)])
    func storeAcceptsKnownDocumentVersions(version: Int, accepted: Bool) async throws {
        let store = SubscriptionStore(client: VersionedClient(version: version))
        store.configure(HubConfiguration(baseURL: URL(string: "https://fixture.example")!, secret: ""))
        await store.refresh()
        #expect((store.document != nil) == accepted)
        #expect((store.errorMessage == nil) == accepted)
    }
}

nonisolated private struct VersionedClient: HubDataClient {
    let version: Int
    func fetchSubscriptions(configuration: HubConfiguration) async throws -> SubscriptionDocument? {
        try JSONDecoder().decode(SubscriptionDocument.self,
                                 from: Data(#"{"version":\#(version),"updatedAt":"1","subscriptions":[]}"#.utf8))
    }
    func fetchStats(configuration: HubConfiguration) async throws -> HubStats { throw HubClientError.streamEnded }
    func fetchHistory(configuration: HubConfiguration) async throws -> UsageHistory { .empty }
    func statsStream(configuration: HubConfiguration) async -> AsyncThrowingStream<HubStats, any Error> {
        AsyncThrowingStream { $0.finish() }
    }
}
