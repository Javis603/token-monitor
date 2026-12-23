import SwiftUI

/// Names, artwork and colours for limits providers and model vendors, read from
/// the generated `VendorCatalog`. Clients go through `ClientPresentation`,
/// because a client can carry its own name or artwork under a vendor's id.
nonisolated enum ProviderPresentation {
    static let fallbackAssetName = "VendorTokenMonitor"

    static func displayName(for provider: String?) -> String {
        guard let provider, let id = normalizedID(provider) else { return "Provider" }
        return VendorCatalog.limitProviderLabels[id]
            ?? VendorCatalog.vendorLabels[id]
            ?? VendorCatalog.clientLabels[id]
            ?? provider.capitalized
    }

    static func assetName(for provider: String?) -> String {
        guard let id = normalizedID(provider), let mark = VendorCatalog.marks[id] else { return fallbackAssetName }
        return assetName(artwork: mark.artwork)
    }

    static func assetName(artwork: String) -> String { "vendor-\(artwork)" }

    /// Monochrome brands use the label colour so marks and meters stay visible
    /// on both appearances.
    static func color(for provider: String?) -> Color {
        guard let id = normalizedID(provider), let mark = VendorCatalog.marks[id] else { return rgb(0x6AB4F0) }
        guard let color = mark.color else { return .primary }
        guard let dark = mark.darkColor else { return rgb(color) }
        return Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? uiColor(dark) : uiColor(color) })
    }

    static func modelVendor(for model: String) -> String? {
        let name = model.lowercased()
        let range = NSRange(name.startIndex..., in: name)
        return modelRules.first { $0.expression.firstMatch(in: name, range: range) != nil }?.vendor
    }

    static func modelAssetName(for model: String) -> String {
        assetName(for: modelVendor(for: model))
    }

    static func normalizedID(_ raw: String?) -> String? {
        guard let id = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !id.isEmpty else { return nil }
        return VendorCatalog.aliases[id] ?? id
    }

    private static let modelRules = VendorCatalog.modelRules.compactMap { rule in
        (try? NSRegularExpression(pattern: rule.pattern)).map { (expression: $0, vendor: rule.vendor) }
    }

    private static func rgb(_ hex: UInt32) -> Color { Color(uiColor: uiColor(hex)) }

    private static func uiColor(_ hex: UInt32) -> UIColor {
        UIColor(
            red: CGFloat((hex >> 16) & 0xff) / 255,
            green: CGFloat((hex >> 8) & 0xff) / 255,
            blue: CGFloat(hex & 0xff) / 255,
            alpha: 1
        )
    }
}
