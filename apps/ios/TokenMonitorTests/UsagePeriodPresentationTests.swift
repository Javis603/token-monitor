import Foundation
import Testing
@testable import TokenMonitor

@MainActor
struct UsagePeriodPresentationTests {
    private let zone = TimeZone(identifier: "Asia/Hong_Kong")!
    /// Thursday, noon in Hong Kong.
    private let now = Date.hubTimestamp(from: "2026-12-24T04:00:00Z")!
    private let english = Locale(identifier: "en_US")

    @Test func everyPeriodBelongsToExactlyOneScope() {
        let listed = UsagePeriodScope.allCases.flatMap(\.variants)
        #expect(listed.count == UsagePeriodKey.allCases.count)
        #expect(Set(listed) == Set(UsagePeriodKey.allCases))
        for scope in UsagePeriodScope.allCases { #expect(scope.variants.allSatisfy { $0.scope == scope }) }
    }

    @Test func dateLabelNamesTheDaysShown() {
        func label(_ period: UsagePeriodKey) -> String? { period.dateLabel(now: now, zone: zone, locale: english) }
        #expect(label(.today) == "Thu, Dec 24")
        #expect(label(.yesterday) == "Wed, Dec 23")
        // The formatter separates with thin spaces around an en dash.
        #expect(label(.week)?.filter { !$0.isWhitespace } == "Dec21–24")
        #expect(label(.last30)?.filter { !$0.isWhitespace } == "Nov25–Dec24")
        #expect(label(.allTime) == nil)
    }

    private func history(days: [(String, Double)] = [], months: String = "[]") throws -> UsageHistory {
        let daily = days.map { #"{"date":"\#($0.0)","tokens":\#($0.1),"cost":1}"# }.joined(separator: ",")
        return try JSONDecoder().decode(UsageHistory.self, from: Data(#"{"daily":[\#(daily)],"monthly":\#(months)}"#.utf8))
    }

    @Test func barsMarkThePeriodAndTakeTodayFromTheLiveTotal() throws {
        let live = UsagePeriod(totalTokens: 500, costUsd: 5, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0,
                           clients: [:], clientCosts: [:], models: [:], modelCosts: [:])
        let history = try history(days: [("2026-12-22", 200), ("2026-12-24", 1)])
        let series = UsageBars.make(history: history, period: .yesterday, live: live, now: now, timeZone: zone)
        #expect(series.bars.count == 14)
        #expect(series.bars.last?.tokens == 500)
        #expect(series.bars.filter(\.inPeriod).count == 1)
        #expect(series.bars[12].inPeriod)
        // A day the history does not have is unknown, not zero.
        #expect(series.bars[12].tokens == nil)
        #expect(series.bars[11].tokens == 200)
        #expect(UsageBars.make(history: history, period: .month, live: live, now: now, timeZone: zone).bars.count == 30)
    }

    @Test func allTimeChartsMonths() throws {
        let history = try history(months: #"[{"month":"2026-11","tokens":70,"cost":1}]"#)
        let series = UsageBars.make(history: history, period: .allTime, live: .unknown, now: now, timeZone: zone)
        #expect(series.unit == .month)
        #expect(series.bars.count == 12)
        #expect(series.bars[10].tokens == 70)
        #expect(series.bars[11].tokens == nil)
        #expect(!series.isEmpty)
    }
}
