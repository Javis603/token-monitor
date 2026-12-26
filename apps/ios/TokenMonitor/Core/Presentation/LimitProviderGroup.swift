import Foundation

/// Groups accounts without changing the Hub's provider or account ordering.
nonisolated struct LimitProviderGroup: Identifiable {
    let id: String
    var accounts: [LimitProvider]

    static func grouped(_ providers: [LimitProvider]) -> [LimitProviderGroup] {
        var groups: [LimitProviderGroup] = []
        var indices: [String: Int] = [:]
        for provider in providers {
            let id = provider.normalizedProviderID
            let key = id.isEmpty ? provider.id : id
            if let index = indices[key] {
                groups[index].accounts.append(provider)
            } else {
                indices[key] = groups.count
                groups.append(LimitProviderGroup(id: key, accounts: [provider]))
            }
        }
        return groups
    }
}
