import Foundation

nonisolated struct UsagePeriod: Decodable, Sendable {
    var projectDetailsUnavailable: Bool? = nil
    var projects: [String: ProjectUsage]? = nil
    let totalTokens: Double?
    let costUsd: Double?
    let cacheReadTokens: Double?
    let cacheWriteTokens: Double?
    let outputTokens: Double?
    let clients: [String: Double]?
    let clientCosts: [String: Double]?
    var models: [String: Double]?
    var modelCosts: [String: Double]?
    var sessions: [String: SessionUsage]? = nil
    var sessionDetailsOmitted: Int? = nil
    var historyOnlyDetails: Bool? = nil
    var sessionActivity: [String: LiveSessionActivity]? = nil
    var capabilities: Capabilities? = nil
    var unclassifiedTokens: Double? = nil
    var timedTokens: Double? = nil
    var timedOutputTokens: Double? = nil
    var timedDurationMs: Double? = nil
    var unpricedTokens: Double? = nil
    var clientUnpricedTokens: [String: Double]? = nil
    var modelUnpricedTokens: [String: Double]? = nil
    var modelThroughput: [String: ModelThroughput]? = nil

    struct Capabilities: Decodable, Sendable {
        let tokenComponents: Bool?
        let throughput: Bool?
    }

    // Missing periods carry unknown counters. A wire-level zero remains zero.
    static let unknown = UsagePeriod(totalTokens: nil, costUsd: nil,
        cacheReadTokens: nil, cacheWriteTokens: nil, outputTokens: nil,
        clients: nil, clientCosts: nil, models: nil, modelCosts: nil)

    static let empty = UsagePeriod(
        totalTokens: 0,
        costUsd: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        clients: [:],
        clientCosts: [:],
        models: [:],
        modelCosts: [:]
    )

    struct Components {
        let input, read, write, output, unclassified: Double
    }

    /// Only infer uncached input when all the other counters are accounted for.
    var components: Components? {
        guard let totalTokens, totalTokens > 0 else { return nil }
        let read = cacheReadTokens ?? 0, write = cacheWriteTokens ?? 0, output = outputTokens ?? 0
        let remainder = totalTokens - read - write - output
        let complete = cacheReadTokens != nil && cacheWriteTokens != nil && outputTokens != nil
        let knownInput = complete && (capabilities?.tokenComponents != false || unclassifiedTokens != nil)
        let unknown = knownInput ? (unclassifiedTokens ?? 0) : remainder
        guard min(read, write, output, unknown) >= 0, unknown <= remainder else { return nil }
        return Components(input: remainder - unknown, read: read, write: write, output: output, unclassified: unknown)
    }

    /// The desktop input breakdown excludes output and unclassified tokens.
    var cacheHitPercent: Double? {
        guard let totalTokens, totalTokens.isFinite, totalTokens >= 0,
              let cacheReadTokens, cacheReadTokens.isFinite, cacheReadTokens >= 0,
              let outputTokens, outputTokens.isFinite, outputTokens >= 0 else { return nil }
        let unknown = unclassifiedTokens ?? 0
        guard unknown.isFinite, unknown >= 0 else { return nil }
        // An explicit unknown portion permits a rate for the classified input.
        // A false capability without that breakdown still cannot prove a rate.
        guard capabilities?.tokenComponents != false || unknown > 0 else { return nil }
        let classified = totalTokens - min(totalTokens, unknown)
        let read = min(classified, cacheReadTokens)
        let output = min(classified - read, outputTokens)
        let input = classified - output
        guard input > 0 else { return nil }
        return read / input * 100
    }

    var cacheHitUsesPartialData: Bool {
        cacheHitPercent != nil && (unclassifiedTokens ?? 0) > 0
    }

    /// Only output that has its own reported duration contributes to this average.
    var averageOutputTokensPerSecond: Double? {
        guard capabilities?.throughput != false,
              let timedOutputTokens, timedOutputTokens.isFinite, timedOutputTokens > 0,
              let timedDurationMs, timedDurationMs.isFinite, timedDurationMs > 0 else { return nil }
        let output = outputTokens.flatMap { $0.isFinite && $0 >= 0 ? $0 : nil }
        let speed = min(timedOutputTokens, output ?? timedOutputTokens) / (timedDurationMs / 1_000)
        return speed.isFinite && speed > 0 ? speed : nil
    }

    var clientEntries: [BreakdownEntry] {
        (clients ?? [:])
            .map { key, value in
                BreakdownEntry(id: key, value: value, cost: clientCosts?[key],
                               unpricedTokens: clientUnpricedTokens?[key] ?? 0)
            }
            .sorted { lhs, rhs in
                lhs.value == rhs.value ? lhs.id < rhs.id : lhs.value > rhs.value
            }
    }

    var modelEntries: [BreakdownEntry] {
        (models ?? [:])
            .map { key, value in
                BreakdownEntry(id: key, value: value, cost: modelCosts?[key],
                               unpricedTokens: modelUnpricedTokens?[key] ?? 0)
            }
            .sorted { lhs, rhs in
                lhs.value == rhs.value ? lhs.id < rhs.id : lhs.value > rhs.value
            }
    }

    /// Joins the period's local `sessionActivity` overlay onto a session, the
    /// same presentation-time copy `sessionWithActivity` makes on the desktop.
    /// Only activity-capable clients receive it, archived sessions never do,
    /// and an observation must beat the merged `liveActivity` by `canReplace`.
    func sessionWithActivity(_ key: String, _ session: SessionUsage, now: Date = .now) -> SessionUsage {
        guard !session.isArchived,
              SessionUsage.activityClients.contains(session.client ?? ""),
              let observation = sessionActivity?[key],
              observation.canReplace(session.liveActivity, now: now) else { return session }
        var result = session
        result.liveActivity = observation
        return result
    }
}

nonisolated struct ProjectUsage: Decodable, Sendable {
    var label: String
    var tokens: Double
    var costUsd: Double? = nil
    var unpricedTokens: Double? = nil
    var clients: [String: Double]
    var models: [String: Double]?

    mutating func add(_ other: ProjectUsage) {
        label = min(label, other.label)
        tokens += other.tokens
        // A missing device price cannot count as a free contribution.
        if let costUsd, let added = other.costUsd {
            self.costUsd = costUsd + added
        } else {
            costUsd = nil
        }
        if let added = other.unpricedTokens { unpricedTokens = (unpricedTokens ?? 0) + added }
        clients.merge(other.clients, uniquingKeysWith: +)
        if let additions = other.models { models = (models ?? [:]).merging(additions, uniquingKeysWith: +) }
    }
}
