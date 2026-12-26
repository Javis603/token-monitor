import SwiftUI

/// A monochrome template glyph: the Token Monitor Σ, or a provider/client mark.
struct ActivityMark: View {
    /// nil draws the Token Monitor Σ.
    let providerID: String?
    var size: CGFloat = 16

    var body: some View {
        Image(ClientPresentation.assetName(for: providerID ?? ""))
            .renderingMode(.template)
            .resizable()
            .scaledToFit()
            .frame(width: size, height: size)
            .accessibilityHidden(true)
    }
}

/// A capsule meter on a tinted track, as on the Limits screen.
struct ActivityMeter: View {
    let fraction: Double?
    let tint: Color
    var height: CGFloat = 6

    var body: some View {
        Capsule()
            .fill(tint.opacity(0.25))
            .overlay(alignment: .leading) {
                if let fraction, fraction.isFinite, fraction > 0 {
                    GeometryReader { proxy in
                        Capsule()
                            .fill(tint)
                            .frame(width: min(1, fraction) * proxy.size.width)
                    }
                }
            }
            .frame(height: height)
            .accessibilityHidden(true)
    }
}
