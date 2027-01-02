import SwiftUI

/// The system's inset grouped list on the app's canvas and card surface.
struct PageList<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        List { Group { content }.listRowBackground(DesignTokens.surface) }
            .modifier(PageListStyle())
    }
}

/// `PageList` with a form's control styling, for settings.
struct PageForm<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        Form { Group { content }.listRowBackground(DesignTokens.surface) }
            .modifier(PageListStyle())
    }
}

private struct PageListStyle: ViewModifier {
    func body(content: Content) -> some View {
        content
            .scrollContentBackground(.hidden)
            .contentMargins(.horizontal, DesignTokens.screenPadding, for: .scrollContent)
            .background(DesignTokens.canvas)
    }
}
