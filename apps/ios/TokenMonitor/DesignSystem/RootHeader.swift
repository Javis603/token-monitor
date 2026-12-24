import SwiftUI

/// A root tab's one-row header: a compact title, or desktop's `Σ.` on Overview,
/// with the page's controls beside it. The navigation title stays set for the
/// back button of pushed pages.
private struct RootHeader<Controls: ToolbarContent>: ViewModifier {
    let title: LocalizedStringKey
    let mark: String?
    @ToolbarContentBuilder let controls: Controls

    func body(content: Content) -> some View {
        content
            .navigationTitle(title)
            .toolbarTitleDisplayMode(.inline)
            .toolbar(removing: .title)
            // The heading has no glass of its own to keep it apart from the page.
            .scrollEdgeEffectStyle(.hard, for: .top)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    heading
                        .lineLimit(1)
                        .fixedSize()
                        .accessibilityLabel(title)
                        .accessibilityAddTraits(.isHeader)
                }
                .sharedBackgroundVisibility(.hidden)
                controls
            }
    }

    private var heading: Text {
        if let mark {
            Text(verbatim: mark).font(.system(.title2, design: .monospaced).weight(.bold))
        } else {
            Text(title).font(.title2.weight(.semibold))
        }
    }
}

extension View {
    func rootHeader(_ title: LocalizedStringKey, mark: String? = nil,
                    @ToolbarContentBuilder controls: () -> some ToolbarContent) -> some View {
        modifier(RootHeader(title: title, mark: mark, controls: controls))
    }

    func rootHeader(_ title: LocalizedStringKey) -> some View {
        rootHeader(title) { ToolbarItemGroup {} }
    }
}
