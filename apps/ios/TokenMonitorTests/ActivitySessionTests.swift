import Foundation
import Testing
@testable import TokenMonitor

struct ActivitySessionTests {
    @Test func waitingConversationsComeFirstAndOnlyOptedInNamesLeaveTheApp() throws {
        let now = Date.now
        var sessions: [String: [String: Any]] = [:]
        for index in 0...6 {
            sessions["codex:\(index)"] = [
                "client": "codex", "sessionId": "\(index)", "totalTokens": 1,
                "lastUsedAt": now.addingTimeInterval(-Double(index + 1)).formatted(.iso8601),
                "turnEnded": false, "waitingForInput": index == 6,
                "title": index == 6 ? "Review\n  changes" : String(repeating: "好", count: 50),
                "projectLabel": index == 6 ? "Private Project" : "/Users/private/folder"
            ]
        }
        let data = try JSONSerialization.data(withJSONObject: [
            "updatedAt": now.formatted(.iso8601), "periods": ["today": ["sessions": sessions]]
        ])
        let stats = try JSONDecoder().decode(HubStats.self, from: data)
        let hidden = TokenMonitorSharedPayload.Snapshot.make(stats: stats, history: .empty, now: now)
        let privateRows = try #require(hidden.agents?.rows)
        #expect(privateRows.count == 5)
        #expect(privateRows.allSatisfy { $0.title == nil && $0.project == nil })

        let named = TokenMonitorSharedPayload.Snapshot.make(stats: stats, history: .empty, now: now, showSessionNames: true)
        let agents = try #require(named.agents)
        #expect(agents.count == 7)
        #expect(agents.waiting == 1)
        let rows = try #require(agents.rows)
        #expect(rows.count == 5)
        #expect(rows.first == .init(client: "codex", waiting: true, title: "Review changes", project: "Private Project"))
        #expect(rows.dropFirst().allSatisfy { $0.title?.utf8.count == 96 && $0.project == nil })

        let incoming = ActivityState(updatedAt: now, agents: agents)
        let revoked = ActivityContext(state: incoming, preferences: .default, isStale: false)
        #expect(revoked.rows == privateRows)
        let stale = ActivityContext(state: incoming, preferences: .init(showSessionNames: true), isStale: true)
        #expect(stale.rows.isEmpty)

        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: url) }
        let cache = SharedSnapshotStore(fileURL: url)
        try cache.updateSnapshot(named)
        let cached = try #require(try cache.load().snapshot)
        #expect(cached.agents == nil)
        let json = try String(contentsOf: url, encoding: .utf8)
        #expect(!json.contains(#""agents""#))
        #expect(!json.contains("Private Project"))
    }
}
