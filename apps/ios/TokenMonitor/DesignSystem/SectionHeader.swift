import SwiftUI

/// A section title above its card. With a route or action the title itself is
/// the way in, marked by a chevron, so sections need no separate "All" button.
struct SectionHeader<Accessory: View>: View {
    let title: LocalizedStringKey
    var route: AppRoute?
    var action: (() -> Void)?
    @ViewBuilder let accessory: Accessory

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Group {
                if let route {
                    NavigationLink(value: route) { label(disclosed: true) }
                } else if let action {
                    Button(action: action) { label(disclosed: true) }
                } else {
                    label(disclosed: false)
                }
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(.isHeader)
            Spacer(minLength: 8)
            accessory
                .font(.footnote)
                .foregroundStyle(.secondary)
        }
        .padding(.horizontal, 4)
    }

    private func label(disclosed: Bool) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 5) {
            Text(title)
                .font(.title3.weight(.semibold))
            if disclosed {
                Image(systemName: "chevron.right")
                    .font(.footnote.weight(.bold))
                    .foregroundStyle(.secondary)
                    .accessibilityHidden(true)
            }
        }
        .contentShape(.rect.inset(by: -10))
    }
}

extension SectionHeader where Accessory == EmptyView {
    init(_ title: LocalizedStringKey, route: AppRoute? = nil, action: (() -> Void)? = nil) {
        self.init(title: title, route: route, action: action) { EmptyView() }
    }
}

/// A titled block of a card page.
struct PageSection<Header: View, Content: View>: View {
    @ViewBuilder let header: Header
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: DesignTokens.headerSpacing) {
            header
            content
        }
    }
}

extension PageSection where Header == SectionHeader<EmptyView> {
    init(_ title: LocalizedStringKey, route: AppRoute? = nil, action: (() -> Void)? = nil, @ViewBuilder content: () -> Content) {
        self.init(header: { SectionHeader(title, route: route, action: action) }, content: content)
    }
}
