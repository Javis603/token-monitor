import Foundation

nonisolated struct LimitsSummary: Decodable, Sendable {
    let updatedAt: String?
    let refreshMs: Double?
    let providers: [LimitProvider]?
}

nonisolated struct AccountPresentationDocument: Decodable, Sendable {
    struct Group: Decodable, Sendable {
        let labels: [String: String]?
        let order: [String]?
    }
    let revision: Int
    let value: [String: Group]?

    func apply(to summary: LimitsSummary?) -> LimitsSummary? {
        guard let summary, let providers = summary.providers, let value else { return summary }
        let grouped = Dictionary(grouping: providers, by: \.normalizedProviderID)
        var seen = Set<String>()
        var result: [LimitProvider] = []
        for row in providers where seen.insert(row.normalizedProviderID).inserted {
            let id = row.normalizedProviderID
            let group = value[id]
            let order = group?.order ?? []
            let rows = (grouped[id] ?? []).sorted {
                (order.firstIndex(of: $0.selectionKey) ?? Int.max) < (order.firstIndex(of: $1.selectionKey) ?? Int.max)
            }
            let canonical = Set(rows.map(\.selectionKey))
            for var provider in rows {
                let aliases = (provider.accountKeyAliases ?? []).map {
                    id == "alibaba" ? "\($0):\(provider.region ?? "cn")" : $0
                }.filter { !canonical.contains($0) }
                let labelKeys = [provider.selectionKey] + aliases
                if let label = labelKeys.lazy.compactMap({ group?.labels?[$0] }).first, !label.isEmpty {
                    provider.presentationLabel = label
                }
                result.append(provider)
            }
        }
        return LimitsSummary(updatedAt: summary.updatedAt, refreshMs: summary.refreshMs, providers: result)
    }
}
