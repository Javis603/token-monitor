import Foundation
import Testing
@testable import TokenMonitor

struct HeatmapModelTests {
    @Test func trendWindowIncludesExactlyTheRequestedCalendarDays() throws {
        let calendar = Calendar(identifier: .gregorian)
        let today = calendar.startOfDay(for: .now)
        for range in TrendRange.allCases {
            let window = range.dateWindow(endingAt: today, calendar: calendar)
            #expect(window.upperBound == today)
            #expect(calendar.dateComponents([.day], from: window.lowerBound, to: today).day == range.dayCount - 1)
        }
    }

    @Test func includesTodaysReadingAtLocalMidnight() {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .current
        let today = calendar.startOfDay(for: .now)
        let components = calendar.dateComponents([.year, .month, .day], from: today)
        let dayKey = String(format: "%04d-%02d-%02d", components.year!, components.month!, components.day!)
        let day = HistoryDay(date: dayKey, tokens: 42, cost: 1, messages: nil, activeTimeMs: nil)
        let model = HeatmapModel.make(days: [day], metric: .tokens, weekCount: 1, referenceDate: today)
        let cell = model.weeks.flatMap(\.cells).first { calendar.isDate($0.date, inSameDayAs: today) }
        #expect(cell?.tokens == 42)
        #expect(model.activeDays == 1)
    }

    @Test func missingDayIsNotAReportedZero() throws {
        let date = try #require(Date.hubDay(from: "2026-07-31", timeZone: .current))
        let day = HistoryDay(date: "2026-07-31", tokens: 0, cost: 0, messages: nil, activeTimeMs: nil)
        let model = HeatmapModel.make(days: [day], metric: .tokens, weekCount: 1, referenceDate: date)
        let missing = try #require(model.cell(atColumn: 0, row: 0))
        let zero = try #require(model.cell(on: date))
        let locale = Locale(identifier: "en_US")
        let noData = String(localized: "No data", locale: locale)
        #expect(missing.readout(currency: .usd, locale: locale).hasSuffix(noData))
        #expect(zero.readout(currency: .usd, locale: locale).hasSuffix(MetricFormatter.currencyFromUSD(0, currency: .usd)))
    }

    @Test func changingHeatmapMetricChangesIntensityButKeepsActivityAndPrices() throws {
        let end = try #require(Date.hubDay(from: "2026-07-31", timeZone: .current))
        let days = [
            HistoryDay(date: "2026-07-30", tokens: 100, cost: 1, messages: nil, activeTimeMs: nil),
            HistoryDay(date: "2026-07-31", tokens: 1, cost: 10, messages: nil, activeTimeMs: nil, unpricedTokens: 1)
        ]
        let tokens = HeatmapModel.make(days: days, metric: .tokens, weekCount: 1, referenceDate: end)
        let cost = HeatmapModel.make(days: days, metric: .cost, weekCount: 1, referenceDate: end)
        let selected = try #require(cost.cell(on: end))
        #expect(selected.intensity == 4)
        #expect(try #require(tokens.cell(on: end)).intensity < selected.intensity)
        #expect(selected.unpricedTokens == 1)
        #expect(tokens.activeDays == 2)
        #expect(cost.activeDays == tokens.activeDays)
    }

    @Test func selectedDayDistinguishesUnpricedUsageFromFreeUsage() throws {
        let date = try #require(Date.hubDay(from: "2026-07-31", timeZone: .current))
        let locale = Locale(identifier: "en_US")
        func cell(cost: Double, unpriced: Double?) throws -> HeatmapModel.Cell {
            let day = HistoryDay(date: "2026-07-31", tokens: 200, cost: cost, messages: nil,
                                 activeTimeMs: nil, unpricedTokens: unpriced)
            let model = HeatmapModel.make(days: [day], metric: .tokens, weekCount: 1, referenceDate: date)
            return try #require(model.cell(on: date))
        }

        let unknown = try cell(cost: 0, unpriced: 100)
        let unavailable = String(localized: "No data", locale: locale)
        #expect(unknown.readout(currency: .usd, locale: locale).hasSuffix(" · —"))
        #expect(unknown.readout(currency: .usd, locale: locale, spoken: true).hasSuffix(" · \(unavailable)"))

        let partial = try cell(cost: 2, unpriced: 100)
        let amount = MetricFormatter.currencyFromUSD(2, currency: .usd)
        let spoken = String(localized: "\(amount), excluding unpriced usage", locale: locale)
        #expect(partial.readout(currency: .usd, locale: locale).hasSuffix(" · \(amount) + ?"))
        #expect(partial.readout(currency: .usd, locale: locale, spoken: true).hasSuffix(" · \(spoken)"))

        let free = try cell(cost: 0, unpriced: nil)
        let zero = MetricFormatter.currencyFromUSD(0, currency: .usd)
        #expect(free.readout(currency: .usd, locale: locale).hasSuffix(" · \(zero)"))
    }

    @Test
    func usesDesktopHeatmapIntensityThresholds() throws {
        let referenceDate = try #require(
            Date.hubDay(from: "2026-07-31", timeZone: .current)?.addingTimeInterval(12 * 3600)
        )
        let days = [
            HistoryDay(
                date: "2026-07-26",
                tokens: 100,
                cost: 10,
                messages: nil,
                activeTimeMs: nil
            ),
            HistoryDay(
                date: "2026-07-27",
                tokens: 10,
                cost: 7.5,
                messages: nil,
                activeTimeMs: nil
            ),
            HistoryDay(
                date: "2026-07-28",
                tokens: 50,
                cost: 5,
                messages: nil,
                activeTimeMs: nil
            ),
            HistoryDay(
                date: "2026-07-29",
                tokens: 5,
                cost: 2.5,
                messages: nil,
                activeTimeMs: nil
            ),
            HistoryDay(
                date: "2026-07-30",
                tokens: 1,
                cost: 0.1,
                messages: nil,
                activeTimeMs: nil
            )
        ]

        let model = HeatmapModel.make(
            days: days,
            metric: .tokens,
            weekCount: 1,
            referenceDate: referenceDate
        )
        let intensities = Dictionary(
            uniqueKeysWithValues: model.weeks
                .flatMap(\.cells)
                .filter { $0.tokens > 0 }
                .map { ($0.tokens, $0.intensity) }
        )

        #expect(intensities[100] == 4)
        #expect(intensities[10] == 1)
        #expect(intensities[50] == 3)
        #expect(intensities[5] == 1)
        #expect(intensities[1] == 1)
        #expect(model.activeDays == 5)
        #expect(model.peakValue == 100)
    }
    @Test func distinguishesMissingHistoryFromReportedZeroAndExcludesFutureDays() throws {
        let referenceDate = try #require(Date.hubDay(from: "2026-07-31", timeZone: .current)?.addingTimeInterval(12 * 3600))
        let days = [
            HistoryDay(date: "2026-07-30", tokens: 0, cost: nil, messages: nil, activeTimeMs: nil),
            HistoryDay(date: "2026-08-01", tokens: 999, cost: 10, messages: nil, activeTimeMs: nil)
        ]
        let model = HeatmapModel.make(days: days, metric: .tokens, weekCount: 1, referenceDate: referenceDate)
        let cells = model.weeks.flatMap(\.cells)
        #expect(cells.filter { $0.tokens == 0 }.count == 1)
        #expect(cells.filter { !$0.tokens.isFinite }.count == 6)
        #expect(cells.filter(\.isFuture).count == 1)
        #expect(model.peakValue == 0)
        #expect(model.activeDays == 0)
        let empty = HeatmapModel.make(days: [], metric: .cost, weekCount: 1, referenceDate: referenceDate)
        #expect(empty.weeks.flatMap(\.cells).allSatisfy { !$0.cost.isFinite })
        #expect(!empty.peakValue.isFinite)
    }

}
