import SwiftUI

/// A monochrome brand glyph that fills whatever frame it is given.
struct BrandMark: View {
    let asset: String

    var body: some View {
        Image(asset)
            .renderingMode(.template)
            .resizable()
            .scaledToFit()
            .foregroundStyle(.primary)
    }
}

struct ProviderMark: View {
    let provider: String?
    var size: CGFloat = 18
    var isClient = false

    var body: some View {
        BrandMark(asset: isClient ? ClientPresentation.assetName(for: provider ?? "") : ProviderPresentation.assetName(for: provider))
            .frame(width: size, height: size)
            .accessibilityHidden(true)
    }
}
