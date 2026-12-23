import Foundation

nonisolated struct HistoryDay: Decodable, Identifiable, Sendable {
    let date: String?
    let tokens: Double?
    let cost: Double?
    let messages: Double?
    let activeTimeMs: Double?
    var unpricedTokens: Double? = nil

    struct Attribution: Decodable, Equatable, Sendable {
        var tokens, cost, unpricedTokens: Double?
    }
    var perModel: [String: Attribution]? = nil
    var perClient: [String: Attribution]? = nil
    var cacheReadTokens, cacheWriteTokens, outputTokens, unclassifiedTokens: Double?
    var tokenComponentsAvailable: Bool?

    var usage: UsagePeriod {
        var result = UsagePeriod(totalTokens: tokens, costUsd: cost,
            cacheReadTokens: cacheReadTokens ?? 0, cacheWriteTokens: cacheWriteTokens ?? 0,
            outputTokens: outputTokens ?? 0, clients: perClient?.compactMapValues(\.tokens),
            clientCosts: perClient?.compactMapValues(\.cost), models: perModel?.compactMapValues(\.tokens),
            modelCosts: perModel?.compactMapValues(\.cost))
        let known = (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0) + (outputTokens ?? 0)
        result.unclassifiedTokens = unclassifiedTokens ?? (tokenComponentsAvailable == true ? 0 : max(0, (tokens ?? 0) - known))
        result.capabilities = .init(tokenComponents: tokenComponentsAvailable == true, throughput: false)
        result.unpricedTokens = unpricedTokens
        result.clientUnpricedTokens = perClient?.compactMapValues(\.unpricedTokens)
        result.modelUnpricedTokens = perModel?.compactMapValues(\.unpricedTokens)
        return result
    }

    var id: String { date ?? "unknown-day" }

    var localDateValue: Date? {
        Date.hubDay(from: date, timeZone: .autoupdatingCurrent)
    }

    var dateValue: Date? {
        Date.hubDay(from: date)
    }
}
