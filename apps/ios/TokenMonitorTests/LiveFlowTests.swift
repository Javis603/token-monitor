import Foundation
import Testing
@testable import TokenMonitor

struct LiveFlowTests {
    private let now = Date(timeIntervalSince1970: 1_791_000_000)

    private func session(_ id: String, client: String = "codex", project: String? = "Web", tokens: Double = 100,
                         device: String? = "mac", minutesAgo: Double = 1, ended: Bool = false) -> SessionListEntry {
        var usage = SessionUsage(client: client, sessionId: id, title: id, projectLabel: project, totalTokens: tokens,
                                 lastUsedAt: now.addingTimeInterval(-minutesAgo * 60).formatted(.iso8601), turnEnded: ended)
        usage.sourceDeviceID = device
        return SessionListEntry(id: id, session: usage, reviews: [])
    }

    private func device(_ id: String, tokens: Double, projects: [String: ProjectUsage]? = nil) -> DeviceSnapshot {
        var usage = UsagePeriod(totalTokens: tokens, costUsd: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0,
                                clients: ["codex": tokens], clientCosts: nil)
        usage.projects = projects
        return DeviceSnapshot(deviceId: id, hostname: id, platform: nil, osName: nil, osVersion: nil, agentVersion: nil,
                              updatedAt: nil, receivedAt: nil, ageMs: nil, stale: false, periods: ["today": usage])
    }

    private func graph(_ entries: [SessionListEntry], projects: [String: ProjectUsage]? = nil, clients: [String: Double]? = nil,
                       devices: [DeviceSnapshot], capacity: LiveFlowGraph.Capacity = .init()) -> LiveFlowGraph {
        var usage = UsagePeriod(totalTokens: 1, costUsd: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, clients: clients, clientCosts: nil)
        usage.projects = projects
        return .make(entries: entries, usage: usage, devices: devices, period: .today, now: now, capacity: capacity)
    }

    @Test func activeWorkLinksADeviceToItsProjectAndSession() throws {
        let web = ProjectUsage(label: "Web", tokens: 500, clients: ["codex": 500], models: nil)
        let result = graph([session("a"), session("b", client: "claude", project: " web ", ended: true)],
                           projects: ["w": web], devices: [device("mac", tokens: 500, projects: ["w": web])])
        // Labels that differ in case or spacing are one project, with its own total.
        let hub = try #require(result.hubs.first)
        #expect(result.hubs.count == 1)
        #expect(hub.kind == .project(key: "w"))
        #expect(hub.tokens == 500)
        #expect(hub.active == 1)
        let link = try #require(result.deviceLinks.first)
        #expect(link.isActive)
        #expect(link.clients == ["codex"])
        #expect(result.devices.first?.active == 1)
        #expect(result.sessionLinks.map(\.isActive) == [true, false])
        #expect(result.hasLiveLink)
    }

    @Test func finishedWorkKeepsItsLinksButCarriesNoLight() {
        let result = graph([session("a", ended: true)], devices: [device("mac", tokens: 100)])
        #expect(result.deviceLinks.count == 1)
        #expect(!result.hasLiveLink)
    }

    @Test func toolsStandInWhenNoSessionNamesAProject() {
        let result = graph([session("a", project: nil), session("b", client: "claude", project: nil)],
                           clients: ["codex": 900, "claude": 300], devices: [device("mac", tokens: 1_200)])
        #expect(result.groupsByTool)
        #expect(result.hubs.map(\.id) == ["tool:codex", "tool:claude"])
        #expect(result.hubs.map(\.tokens) == [900, 300])
        #expect(result.sessionLinks.count == 2)
    }

    @Test func aSessionWithoutOneKnownDeviceIsNotAttributedToAny() {
        let result = graph([session("a", device: nil)], devices: [device("mac", tokens: 100), device("pc", tokens: 50)])
        #expect(result.deviceLinks.isEmpty)
        #expect(result.devices.allSatisfy { $0.active == 0 })
        #expect(result.sessionLinks.count == 1)
    }

    @Test func rowLabelsPreserveGraphLinksWithoutInventingSessionDevices() throws {
        let result = graph([session("a"), session("b", device: "pc"), session("c", project: nil)],
                           devices: [device("mac", tokens: 200), device("pc", tokens: 100), device("other", tokens: 10)])
        let web = try #require(result.hubs.first)
        #expect(result.linkedDeviceNames(for: web) == ["mac", "pc"])
        let named = try #require(result.sessions.first { $0.id == "a" })
        let unassigned = try #require(result.sessions.first { $0.id == "c" })
        #expect(result.sessionContext(for: named) == "Web · Codex")
        #expect(result.sessionContext(for: unassigned) == "Codex")
        let byTool = graph([session("a", project: nil)], devices: [])
        let toolSession = try #require(byTool.sessions.first)
        #expect(byTool.sessionContext(for: toolSession) == "Codex")
    }

    @Test func activeProjectsKeepTheirPlaceAndTotalsCountWhatIsLeftOut() {
        let entries = (0..<6).map { session("s\($0)", project: "p\($0)", tokens: Double($0 + 1) * 100, minutesAgo: 60) }
            + [session("live", project: "small", tokens: 1)]
        let result = graph(entries, devices: [device("mac", tokens: 1)], capacity: .init(devices: 3, hubs: 3, sessions: 2))
        #expect(result.hubs.map(\.title) == ["small", "p5", "p4"])
        #expect(result.sessions.first?.id == "live")
        #expect(result.sessions.count == 2)
        #expect(result.totals.hubs == 7)
        #expect(result.totals.sessions == 7)
    }

    @Test func pulsesLandAsTheNextCardLightsUp() throws {
        let length = 80.0, span = 70.0
        #expect(FlowPulse.state(phase: 0.3, length: length, span: span) == nil)
        let early = try #require(FlowPulse.state(phase: 0.05, length: length, span: span))
        let landing = try #require(FlowPulse.state(phase: 0.22, length: length, span: span))
        #expect(early.center < landing.center)
        #expect(landing.envelope == 1)
        // Hop one leaves at 0.16 of the cycle and lands at 0.38, when projects start to glow.
        let landed = 0.381 * FlowPulse.cycle
        #expect(abs(FlowPulse.phase(at: landed, hop: 0) - 0.221) < 0.001)
        #expect(FlowPulse.sweep(at: landed, column: 1) != nil)
        #expect(FlowPulse.sweep(at: landed, column: 2) == nil)
    }

    @Test func skylineFindsTheDayUnderAFinger() throws {
        let geometry = SkylineGeometry(size: CGSize(width: 340, height: 194), weeks: 20)
        for (week, day) in [(0, 0), (19, 6), (7, 3)] {
            let found = try #require(geometry.cell(at: geometry.ground(Double(week) + 0.5, Double(day) + 0.5)))
            #expect(found == (week, day))
        }
        #expect(geometry.cell(at: .zero) == nil)
        #expect(SkylineGeometry.height(.nan, peak: 10) == 0)
        #expect(SkylineGeometry.height(10, peak: 10) == 1)
    }
}
