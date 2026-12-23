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

/// The desktop dock's ring: a vendor-tinted arc around a monochrome mark.
struct ActivityRing: View {
    let fraction: Double?
    let tint: Color
    /// nil draws the Token Monitor Σ.
    let providerID: String?
    var diameter: CGFloat = 22
    var markScale: CGFloat = 0.42

    var body: some View {
        let width = max(2.4, diameter * 0.12)
        ZStack {
            Circle().stroke(tint.opacity(0.28), lineWidth: width)
            if let fraction {
                Circle()
                    .trim(from: 0, to: fraction)
                    .stroke(tint, style: StrokeStyle(lineWidth: width, lineCap: .round))
                    .rotationEffect(.degrees(-90))
                    .animation(.easeOut(duration: 0.65), value: fraction)
            }
            ActivityMark(providerID: providerID, size: diameter * markScale)
        }
        .padding(width / 2)
        .frame(width: diameter, height: diameter)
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
