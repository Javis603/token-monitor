import ActivityKit
import Foundation

typealias ActivityState = TokenMonitorActivityAttributes.ContentState

/// Only the live conversation summary crosses into ActivityKit.
nonisolated struct TokenMonitorActivityAttributes: ActivityAttributes {
    /// Same opaque owner tag as the Widget snapshot. Never a Hub URL or credential.
    let owner: Data

    func belongs(to selectedOwner: Data?) -> Bool {
        owner == selectedOwner
    }

    struct ContentState: Codable, Hashable, Sendable {
        var updatedAt: Date
        var sourceStale = false
        var agents: Agents

        var isReliable: Bool { !sourceStale && agents.incomplete != true }
        var isConfirmedIdle: Bool { isReliable && agents.count == 0 }

        struct Agents: Codable, Hashable, Sendable {
            var running: Int
            var clients: [String]
            var waiting: Int?
            var incomplete: Bool?
            var rows: [Row]?

            static let none = Agents(running: 0, clients: [])
            var count: Int { running + (waiting ?? 0) }
        }

        struct Row: Codable, Hashable, Sendable {
            let client: String
            let waiting: Bool
            var title: String?
            var project: String?
        }

        func hidingNames() -> Self {
            var result = self
            result.agents.rows = agents.rows?.map { Row(client: $0.client, waiting: $0.waiting) }
            return result
        }

        /// JSON escaping can expand even short labels. Preserve counts and tool
        /// identities ahead of optional names, leaving space for the static attributes.
        static let byteBudget = 3500

        func fittingBudget() -> Self {
            func fits(_ state: Self) -> Bool {
                guard let bytes = try? JSONEncoder().encode(state) else { return false }
                return bytes.count <= Self.byteBudget
            }
            if fits(self) { return self }
            var result = hidingNames()
            if !fits(result) {
                result.agents.rows = nil
                result.agents.clients = []
            }
            return result
        }
    }
}
