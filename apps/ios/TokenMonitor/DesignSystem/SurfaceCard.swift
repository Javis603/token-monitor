import SwiftUI

/// One glass surface per group. Controls and rows inside share its background.
struct SurfaceCard<Content: View>: View {
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    var padding = DesignTokens.cardPadding
    @ViewBuilder let content: Content

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: DesignTokens.cardRadius)
        let padded = content
            .padding(padding)
            .frame(maxWidth: .infinity, alignment: .leading)
        if reduceTransparency {
            padded
                .background(DesignTokens.surface, in: shape)
                .overlay { shape.strokeBorder(DesignTokens.hairline, lineWidth: 0.75) }
        } else {
            padded.glassEffect(.regular, in: shape)
        }
    }
}

/// Rows inside a card with separators inset to the text column.
struct CardRows<Item: Identifiable, Row: View>: View {
    let items: [Item]
    @ViewBuilder let row: (Item) -> Row
    @ScaledMetric(relativeTo: .subheadline) private var markColumn = UsageRowMetrics.markColumn

    var body: some View {
        SurfaceCard(padding: 0) {
            VStack(spacing: 0) {
                ForEach(items) { item in
                    row(item)
                        .padding(.horizontal, DesignTokens.cardPadding)
                        .padding(.vertical, DesignTokens.rowPadding)
                    if item.id != items.last?.id {
                        Divider().padding(.leading, DesignTokens.cardPadding + markColumn)
                    }
                }
            }
        }
    }
}

/// A quiet one-line explanation where a card would otherwise be empty.
struct CardPlaceholder: View {
    let title: LocalizedStringKey
    let systemImage: String

    var body: some View {
        SurfaceCard {
            Label(title, systemImage: systemImage)
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
    }
}
