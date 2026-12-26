import Foundation
import Testing
@testable import TokenMonitor

struct LiveActivityLifecycleTests {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)

    private func snapshot(_ agents: ActivityState.Agents?, age: TimeInterval = 0,
                          stale: Bool = false) -> TokenMonitorSharedPayload.Snapshot {
        .init(updatedAt: now.addingTimeInterval(-age), today: .empty, month: .empty, allTime: .empty,
              limits: [], activity: [], sourceStale: stale, agents: agents)
    }

    @Test func onlyLiveSessionsStartAndConfirmedIdleEndsTheActivity() {
        for running in [0, 1] {
            let frame = snapshot(.init(running: running, clients: ["codex"], waiting: 1 - running), age: 30)
            let state = LiveActivityController.contentState(snapshot: frame, preferences: .default, now: now)
            #expect(LiveActivityController.action(for: state, hasActivity: false, foreground: true) == .start)
            #expect(LiveActivityController.action(for: state, hasActivity: false, foreground: true,
                                                  dismissed: true) == .wait)
            #expect(LiveActivityController.action(for: state, hasActivity: false, foreground: false) == .wait)
            #expect(LiveActivityController.action(for: state, hasActivity: true, foreground: false) == .update)
            #expect(LiveActivityController.content(for: state).staleDate == now.addingTimeInterval(870))
        }
        let idle = LiveActivityController.contentState(snapshot: snapshot(ActivityState.Agents.none), preferences: .default, now: now)
        #expect(LiveActivityController.action(for: idle, hasActivity: false, foreground: true) == .wait)
        #expect(LiveActivityController.action(for: idle, hasActivity: true, foreground: false) == .end)
    }

    @Test func displayChangesAreImmediateAndClockOnlyFramesWaitFourMinutes() {
        let original = ActivityState(updatedAt: now, sourceStale: false, agents: .init(running: 1, clients: ["codex"]))
        var next = original
        next.updatedAt = now.addingTimeInterval(239)
        #expect(!LiveActivityController.needsUpdate(from: original, to: next))
        next.updatedAt = now.addingTimeInterval(240)
        #expect(LiveActivityController.needsUpdate(from: original, to: next))
        next = original
        next.agents.waiting = 1
        #expect(LiveActivityController.needsUpdate(from: original, to: next))
        next = original
        next.sourceStale = true
        #expect(LiveActivityController.needsUpdate(from: original, to: next))
        next.agents = .none
        #expect(!next.isConfirmedIdle)
        next.sourceStale = false
        #expect(next.isConfirmedIdle)
    }

    @Test func remoteSessionUsesTheSameActivityKitSchemaAsLocalUpdates() throws {
        let decoder = JSONDecoder()
        let attributes = try decoder.decode(TokenMonitorActivityAttributes.self, from: Data(
            #"{"startID":"start-7C4D9D4A-0A57-4E7A-AF7B-4A2D5C3A0D8F"}"#.utf8
        ))
        #expect(attributes.startID == "start-7C4D9D4A-0A57-4E7A-AF7B-4A2D5C3A0D8F")
        let state = try decoder.decode(ActivityState.self, from: Data("""
        {"updatedAt":821692800,"sourceStale":false,"agents":{
            "running":0,"waiting":1,"clients":["codex"],"rows":[{"client":"codex","waiting":true}]
        }}
        """.utf8))
        let frame = snapshot(.init(running: 0, clients: ["codex"], waiting: 1,
                                   rows: [.init(client: "codex", waiting: true)]))
        #expect(state == LiveActivityController.contentState(snapshot: frame, preferences: .default, now: now))
    }

    @Test func incompleteOrStaleReadingsNeitherStartNorEndAnActivity() {
        let running = ActivityState.Agents(running: 1, clients: ["codex"])
        let frames = [
            snapshot(nil),
            snapshot(.init(running: 0, clients: [], incomplete: true)),
            snapshot(.init(running: 1, clients: ["codex"], incomplete: true)),
            snapshot(ActivityState.Agents.none, stale: true),
            snapshot(running, age: 900),
            snapshot(running, age: -1)
        ]
        for frame in frames {
            let state = LiveActivityController.contentState(snapshot: frame, preferences: .default, now: now)
            #expect(LiveActivityController.action(for: state, hasActivity: false, foreground: true) == .wait)
            #expect(LiveActivityController.action(for: state, hasActivity: true, foreground: true) == .update)
            #expect(LiveActivityController.content(for: state).staleDate == .distantPast)
        }
        #expect(LiveActivityController.action(for: nil, hasActivity: false, foreground: true) == .wait)
        #expect(LiveActivityController.action(for: nil, hasActivity: true, foreground: true) == .update)
    }

    @Test func namesAreOptInAndCanBeRevokedWithoutAFreshSnapshot() throws {
        let row = ActivityState.Row(client: "codex", waiting: true, title: "Draft", project: "Confidential")
        let frame = snapshot(.init(running: 0, clients: ["codex"], waiting: 1, rows: [row]), age: 60)
        let hidden = LiveActivityController.contentState(snapshot: frame, preferences: .default, now: now)
        #expect(hidden.agents.rows == [.init(client: "codex", waiting: true)])

        var preferences = TokenMonitorSharedPayload.Preferences.default
        preferences.showSessionNames = true
        let named = LiveActivityController.contentState(snapshot: frame, preferences: preferences, now: now)
        #expect(named.agents.rows == [row])
        let current = LiveActivityController.content(for: named)
        preferences.showSessionNames = false
        let update = try #require(LiveActivityController.redaction(of: current, preferences: preferences))
        #expect(update.state == hidden)
        #expect(update.staleDate == current.staleDate)
        #expect(LiveActivityController.redaction(of: update, preferences: preferences) == nil)
    }

    @Test func oversizedNamesDoNotEvictSessionCountsOrToolIdentities() throws {
        let row = ActivityState.Row(client: "codex", waiting: false, title: String(repeating: "響", count: 1_500))
        let frame = snapshot(.init(running: 2, clients: ["codex"], rows: [row]))
        let state = LiveActivityController.contentState(snapshot: frame, preferences: .init(showSessionNames: true), now: now)
        #expect(state.agents.count == 2)
        #expect(state.agents.clients == ["codex"])
        #expect(state.agents.rows == [.init(client: "codex", waiting: false)])
        #expect(try JSONEncoder().encode(state).count <= ActivityState.byteBudget)
    }
}
