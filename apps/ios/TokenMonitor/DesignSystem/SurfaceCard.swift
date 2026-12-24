import SwiftUI

/// The one content container: an opaque grouped surface, like a system list
/// section. Liquid Glass belongs to bars and controls, never to content.
struct SurfaceCard<Content: View>: View {
    var padding = DesignTokens.cardPadding
    @ViewBuilder let content: Content

    var body: some View {
        content
            .padding(padding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(DesignTokens.surface, in: .rect(cornerRadius: DesignTokens.cardRadius))
            .overlay {
                RoundedRectangle(cornerRadius: DesignTokens.cardRadius).strokeBorder(DesignTokens.hairline, lineWidth: 0.75)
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
