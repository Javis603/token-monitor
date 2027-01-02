import SwiftUI

/// What is left of a quota window, in its provider's color.
struct LimitMeter: View {
    let provider: LimitProvider
    let window: LimitWindow
    var height = 6.0

    var body: some View {
        if let remaining = provider.meterPercent(for: window) {
            UsageMeter(value: remaining, maximum: 100, color: ProviderPresentation.color(for: provider.provider),
                       tone: window.meterTone, height: height)
        }
    }

    /// A quota that is running out says so; red is kept for one that has.
    static func tone(provider: LimitProvider, window: LimitWindow) -> Color {
        guard !window.isCredits, let remaining = provider.meterPercent(for: window) else { return .primary }
        return remaining <= 0 ? DesignTokens.critical : remaining <= 15 ? DesignTokens.warning : .primary
    }
}
