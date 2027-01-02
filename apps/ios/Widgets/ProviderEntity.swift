import AppIntents

struct ProviderEntity: AppEntity {
    let id: String
    let name: String

    static let typeDisplayRepresentation = TypeDisplayRepresentation(
        name: "AI Provider"
    )

    static let defaultQuery = ProviderEntityQuery()

    var displayRepresentation: DisplayRepresentation {
        DisplayRepresentation(title: "\(name)")
    }
}

struct ProviderEntityQuery: EntityQuery {
    func entities(for identifiers: [String]) async throws -> [ProviderEntity] {
        identifiers.map { id in
            id == "all" ? allProviders : ProviderEntity(id: id, name: ProviderPresentation.displayName(for: id))
        }
    }

    func suggestedEntities() async throws -> [ProviderEntity] {
        [allProviders] + availableProviders()
    }

    /// An explicit automatic choice can override a named provider in the
    /// app defaults; nil continues to mean "follow app" for existing widgets.
    private var allProviders: ProviderEntity {
        ProviderEntity(id: "all", name: String(localized: "All providers"))
    }

    private func availableProviders() -> [ProviderEntity] {
        guard let payload = try? SharedSnapshotStore().load() else { return [] }
        let limits = payload.snapshot?.visibleLimits(for: payload.preferences) ?? []
        return limits
            .reduce(into: [String: ProviderEntity]()) { result, limit in
                result[limit.providerID] = ProviderEntity(
                    id: limit.providerID,
                    name: ProviderPresentation.displayName(for: limit.providerID)
                )
            }
            .values
            .sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    }
}
