import SwiftUI

/// The scroll container for pages composed of cards. List pages use the
/// system's inset grouped `List` instead.
struct CardPage<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                // One sampling pass for the page's cards; spacing 0 keeps them apart.
                GlassEffectContainer(spacing: 0) {
                    LazyVStack(alignment: .leading, spacing: DesignTokens.sectionSpacing) { content }
                }
                .frame(maxWidth: DesignTokens.readableWidth)
                .frame(maxWidth: .infinity)
                .padding(.horizontal, DesignTokens.screenPadding)
                .padding(.top, 8)
                .padding(.bottom, DesignTokens.sectionSpacing)
            }
            .background(DesignTokens.canvas)
            .task {
                guard let section = LaunchOptions.value("sample-scroll") else { return }
                try? await Task.sleep(for: .milliseconds(300))
                proxy.scrollTo(section, anchor: .top)
            }
        }
    }
}
