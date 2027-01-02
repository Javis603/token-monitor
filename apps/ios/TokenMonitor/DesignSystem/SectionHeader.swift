import SwiftUI

/// A preview's entire heading opens the full collection.
struct SectionHeader<Accessory: View>: View {
    let title: LocalizedStringKey
    var route: AppRoute?
    var action: (() -> Void)?
    @ViewBuilder let accessory: Accessory

    var body: some View {
        Group {
            if let route {
                NavigationLink(value: route) { linkLabel }
            } else if let action {
                Button(action: action) { linkLabel }
            } else {
                HStack(alignment: .firstTextBaseline) {
                    Text(title).font(.headline)
                    Spacer(minLength: 8)
                    accessory.font(.footnote).foregroundStyle(.secondary)
                }
                .padding(.horizontal, 4)
            }
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(.isHeader)
    }

    private var linkLabel: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 5) {
                Text(title).font(.headline)
                Image(systemName: "chevron.forward")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .accessibilityHidden(true)
            }
            Spacer(minLength: 0)
            accessory.font(.footnote).foregroundStyle(.secondary)
        }
        .padding(.horizontal, 4)
        .frame(maxWidth: .infinity, minHeight: DesignTokens.controlHeight, alignment: .leading)
        .contentShape(.rect)
        .padding(.vertical, -DesignTokens.headerSpacing)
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
