import SwiftUI

/// The canvas behind every page: near-black or near-white, with a still wash
/// of the app's blue at the top. It never moves, so it costs one layer.
struct PageBackdrop: View {
    var body: some View {
        DesignTokens.canvas
            .overlay(alignment: .top) {
                EllipticalGradient(colors: [DesignTokens.glow, .clear], center: UnitPoint(x: 0.25, y: 0), endRadiusFraction: 0.9)
                    .frame(height: 460)
            }
            .ignoresSafeArea()
    }
}
