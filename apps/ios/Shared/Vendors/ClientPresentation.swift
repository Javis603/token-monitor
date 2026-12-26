import SwiftUI

/// Names, artwork and colours for tracked clients.
nonisolated enum ClientPresentation {
    static func displayName(for client: String) -> String {
        guard let id = ProviderPresentation.normalizedID(client) else { return "Provider" }
        return VendorCatalog.clientLabels[id] ?? ProviderPresentation.displayName(for: client)
    }

    static func assetName(for client: String) -> String {
        guard let id = ProviderPresentation.normalizedID(client), let artwork = VendorCatalog.clientArtwork[id] else {
            return ProviderPresentation.assetName(for: client)
        }
        return ProviderPresentation.assetName(artwork: artwork)
    }

    static func color(for client: String) -> Color { ProviderPresentation.color(for: client) }
}
