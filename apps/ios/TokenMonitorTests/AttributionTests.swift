import Foundation
import Testing
@testable import TokenMonitor

@MainActor
struct AttributionTests {
    @Test func previewAndDetailRankByTheSelectedMeasure() throws {
        let json = #"""
        {"clients":{"a":100,"b":20,"c":20,"d":15,"e":10,"f":5},
         "clientCosts":{"b":0,"c":0,"d":3,"e":7,"f":10},
         "clientUnpricedTokens":{"c":20,"d":5},
         "models":{"large":500,"small":12},"modelCosts":{"small":15,"large":2}}
        """#
        let usage = try JSONDecoder().decode(UsagePeriod.self, from: Data(json.utf8))
        func rows(_ group: AttributionGroup, _ metric: UsageMetric, preview: Bool = true) -> [AttributionGroup.Reading] {
            group.readings(in: usage, metric: metric, period: .today, devices: [], preview: preview)
        }
        #expect(rows(.tools, .tokens).map(\.id) == ["a", "b", "c", "d"])
        #expect(rows(.tools, .cost).map(\.id) == ["f", "e", "d", "b"])
        let all = rows(.tools, .cost, preview: false)
        #expect(all.map(\.id) == ["f", "e", "d", "b", "a", "c"])
        #expect(all[2].amounts.labels(for: .cost, currency: .usd).primary.hasSuffix(" + ?"))
        #expect(all[3].amounts.value(.cost) == 0)
        #expect(all[4].amounts.value(.cost) == nil)
        #expect(all[5].amounts.value(.cost) == nil)
        #expect(rows(.models, .cost).map(\.id) == ["small", "large"])
    }

    @Test func projectTotalsPreservePartialAndMissingPrices() throws {
        let json = #"{"label":"App","tokens":42,"costUsd":3.5,"unpricedTokens":2,"clients":{"codex":42}}"#
        var project = try JSONDecoder().decode(ProjectUsage.self, from: Data(json.utf8))
        project.add(ProjectUsage(label: "App", tokens: 5, costUsd: 2, unpricedTokens: 1, clients: ["codex": 5]))
        #expect(project.costUsd == 5.5)
        #expect(project.unpricedTokens == 3)
        project.add(ProjectUsage(label: "App", tokens: 10, clients: ["codex": 10]))
        #expect(project.costUsd == nil)
        #expect(project.tokens == 57)
    }

    @Test func deviceRankingUsesTheSelectedPeriod() throws {
        let json = #"""
        [{"deviceId":"a","periods":{"today":{"totalTokens":10,"costUsd":1},"month":{"costUsd":20}}},
         {"deviceId":"b","periods":{"today":{"totalTokens":2,"costUsd":5},"month":{"costUsd":10}}}]
        """#
        let devices = try JSONDecoder().decode([DeviceSnapshot].self, from: Data(json.utf8))
        let group = AttributionGroup.devices
        #expect(group.readings(in: .empty, metric: .cost, period: .today, devices: devices, preview: true).first?.id == "b")
        #expect(group.readings(in: .empty, metric: .cost, period: .month, devices: devices, preview: true).first?.id == "a")
    }
}
