import SwiftUI

/// iOS 26 renders the Lock Screen activity on host glass; the same treatment
/// in the preview keeps it honest.
struct LockScreenGlass: ViewModifier {
    /// Darkening over the material, standing in for the host's vibrancy on a light wallpaper.
    var tint: Double = 0
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    func body(content: Content) -> some View {
        content
            .background {
                if reduceTransparency {
                    Color(uiColor: .secondarySystemGroupedBackground)
                } else if tint > 0 {
                    Color.black.opacity(tint)
                } else {
                    Color.white.opacity(0.14)
                }
            }
            .background(.ultraThinMaterial)
            .clipShape(.rect(cornerRadius: 24, style: .continuous))
    }
}
