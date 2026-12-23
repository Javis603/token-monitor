import Foundation

nonisolated struct HistoryMonth: Decodable, Identifiable, Sendable {
    let month: String?
    let tokens: Double?
    let cost: Double?
    let activeTimeMs: Double?
    var unpricedTokens: Double? = nil
    var perClient: [String: ClientUsage]? = nil

    nonisolated struct ClientUsage: Decodable, Sendable {
        let messages: Double?
        var tokens, cost: Double?
    }

    var messageCount: Double? {
        guard let perClient else { return nil }
        var count = 0.0
        for client in perClient.values {
            guard let messages = client.messages, messages.isFinite, messages >= 0 else { return nil }
            count += messages
        }
        return count.isFinite ? count : nil
    }

    var id: String { month ?? "unknown-month" }

    var localDateValue: Date? {
        Date.hubMonth(from: month, timeZone: .autoupdatingCurrent)
    }

    var dateValue: Date? {
        Date.hubMonth(from: month)
    }
}
