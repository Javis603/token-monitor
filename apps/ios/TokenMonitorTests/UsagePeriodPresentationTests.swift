import Foundation
import Testing
@testable import TokenMonitor

@MainActor
struct UsagePeriodPresentationTests {
    private let zone = TimeZone(identifier: "Asia/Hong_Kong")!
    /// Thursday, noon in Hong Kong.
    private let now = Date.hubTimestamp(from: "2026-12-24T04:00:00Z")!
    private let english = Locale(identifier: "en_US")

    @Test func todayComponentsSeparateUncachedInputAndUnknownUsage() throws {
        var usage = UsagePeriod(totalTokens: 100, costUsd: nil, cacheReadTokens: 40, cacheWriteTokens: 10,
                                outputTokens: 15, clients: nil, clientCosts: nil)
        #expect(usage.components?.input == 35)
        usage.capabilities = .init(tokenComponents: false, throughput: nil)
        #expect(usage.components?.unclassified == 35)
        #expect(usage.components?.input == 0)
        usage.unclassifiedTokens = 20
        let parts = try #require(usage.components)
        #expect(parts.input == 15)
        #expect(parts.input + parts.read + parts.write + parts.output + parts.unclassified == 100)
        usage.unclassifiedTokens = 40
        #expect(usage.components == nil)
        #expect(UsagePeriod.unknown.components == nil)
        #expect(UsagePeriod.empty.components == nil)
    }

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
        #expect(series.bars.filter(\.isOpen).map(\.start) == [series.bars[11].start])
        #expect(!series.isEmpty)
    }

    private func bar(_ day: Int, _ clients: [String: Double], total: Double? = nil) -> UsageBar {
        UsageBar(start: now.addingTimeInterval(Double(day) * 86_400), tokens: total ?? clients.values.reduce(0, +),
                 clients: clients.mapValues { .init(tokens: $0) })
    }

    @Test func aChartNamesFourToolsOrThreeAndTheRest() {
        let few = UsageComposition.make(bars: [bar(0, ["a": 4, "b": 3]), bar(1, ["c": 2, "d": 1])], metric: .tokens)
        #expect(few.leaders == ["a", "b", "c", "d"])
        #expect(!few.hasOther)
        let many = UsageComposition.make(bars: [bar(0, ["a": 5, "b": 4, "c": 3, "d": 2, "e": 1]), bar(1, [:])], metric: .tokens)
        #expect(many.leaders == ["a", "b", "c"])
        #expect(many.hasOther)
        #expect(many.shares(of: bar(0, ["b": 4, "e": 1]), metric: .tokens) == [.init(client: "b", value: 4), .init(client: nil, value: 1)])
        // The shown period leads even when another tool dominates the chart.
        #expect(UsageComposition.make(bars: [bar(0, ["a": 9, "b": 1])], metric: .tokens, period: ["b": 1]).leaders == ["b", "a"])
        // A Hub without a split by tool still charts its totals.
        #expect(UsageComposition.make(bars: [bar(0, [:], total: 7)], metric: .tokens).isEmpty)
    }

    @Test func costLegendKeepsUnpricedUsageForEachToolAndOther() throws {
        let json = """
        {"daily":[
          {"date":"2026-12-21","cost":15,"unpricedTokens":110,"perClient":{
            "a":{"cost":5,"unpricedTokens":100},"b":{"cost":4},"c":{"cost":3},
            "d":{"cost":2,"unpricedTokens":10},"e":{"cost":1}}},
          {"date":"2026-12-22","cost":1,"unpricedTokens":45,"perClient":{
            "a":{"cost":1},"b":{"cost":0,"unpricedTokens":25},"e":{"unpricedTokens":20}}}
        ]}
        """
        let history = try JSONDecoder().decode(UsageHistory.self, from: Data(json.utf8))
        let days = TrendRange.days30.bars(in: history, now: now)
        let composition = UsageComposition.make(bars: days, metric: .cost)
        let selected = try #require(days.first)
        #expect(composition.shares(of: selected, metric: .cost) == [
            .init(client: "a", value: 5, unpricedTokens: 100), .init(client: "b", value: 4),
            .init(client: "c", value: 3), .init(client: nil, value: 3, unpricedTokens: 10)
        ])
        let totals = composition.shares(of: days, metric: .cost)
        #expect(totals == [
            .init(client: "a", value: 6, unpricedTokens: 100), .init(client: "b", value: 4, unpricedTokens: 25),
            .init(client: "c", value: 3), .init(client: nil, value: 3, unpricedTokens: 30)
        ])
        let week = try #require(TrendRange.days90.bars(in: history, now: now).first)
        #expect(composition.shares(of: week, metric: .cost) == totals)
    }

    @Test func averageSkipsTheOpenAndTheMissing() throws {
        let history = try history(days: [("2026-12-21", 10), ("2026-12-22", 20), ("2026-12-24", 900)])
        let bars = UsageBars.make(history: history, period: .today, live: .unknown, now: now, timeZone: zone).bars
        #expect(bars.average(.tokens) == 15)
        #expect(Array(bars.suffix(3)).average(.tokens) == nil)
    }

    @Test(arguments: TrendRange.allCases)
    func trendsKeepEveryCompletedBucketEvenWhenTheCurrentOneIsAbsent(range: TrendRange) throws {
        let today = try #require(Date.hubDay(from: "2026-12-24", timeZone: .current))
        let completed = [("2026-12-03", 20.0), ("2026-12-10", 40.0), ("2026-12-17", 60.0)]
        let past = try history(days: completed)
        let present = try history(days: completed + [("2026-12-24", 900)])
        #expect(range.bars(in: past, now: today).average(.tokens) == 40)
        #expect(range.bars(in: present, now: today).average(.tokens) == 40)
    }

    @Test func dailyBreakdownUsesTheChartWindowBeforeWeeklyGrouping() throws {
        let today = try #require(Date.hubDay(from: "2026-12-24", timeZone: .current))
        let history = try history(days: [
            ("2026-09-25", 50), ("2026-09-26", 0), ("2026-12-22", 11),
            ("2026-12-24", 9), ("2026-12-25", 100)
        ])
        let range = TrendRange.days90
        let days = range.days(in: history, now: today)
        #expect(days.map(\.id) == ["2026-09-26", "2026-12-22", "2026-12-24"])
        #expect(range.bars(in: history, now: today).compactMap(\.tokens) == [0, 20])
    }

    @Test func weeksKeepTheSplitByTool() throws {
        let json = #"{"daily":[{"date":"2026-12-21","tokens":3,"perClient":{"a":{"tokens":3,"cost":1}}},{"date":"2026-12-22","tokens":5,"perClient":{"a":{"tokens":1},"b":{"tokens":4}}}]}"#
        let history = try JSONDecoder().decode(UsageHistory.self, from: Data(json.utf8))
        let week = try #require(UsageHistory.weeklyBuckets(history.daily ?? [], timeZone: zone).first)
        #expect(week.perClient?["a"] == .init(tokens: 4, cost: 1))
        #expect(week.perClient?["b"] == .init(tokens: 4))
    }

    @Test func sessionsGroupByTheirLastDay() {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = zone
        func entry(_ id: String, _ hoursAgo: Double?) -> SessionListEntry {
            let last = hoursAgo.map { now.addingTimeInterval(-$0 * 3_600).formatted(.iso8601) }
            let session = SessionUsage(client: "codex", sessionId: id, lastUsedAt: last, turnEnded: true)
            return SessionListEntry(id: id, session: session, reviews: [])
        }
        // Noon in Hong Kong: thirteen hours ago is already yesterday.
        let days = SessionDay.grouped([entry("a", 1), entry("b", 11), entry("c", 13), entry("d", nil)], calendar: calendar)
        #expect(days.map { $0.entries.map(\.id) } == [["a", "b"], ["c"], ["d"]])
        #expect(days.last?.start == nil)
    }
}
