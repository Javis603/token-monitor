import SwiftUI

nonisolated enum UsageRowMetrics {
    static let markSize: CGFloat = 20
    static let markSpacing: CGFloat = 12
    static let markColumn = markSize + markSpacing
}

/// The row every usage list shares: a mark, a title over quiet detail lines, a
/// trailing reading, and a meter ranked against the largest row.
struct UsageRow<Mark: View, Detail: View, Status: View>: View {
    struct Meter {
        let value: Double?
        let maximum: Double
        let color: Color
    }

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @ScaledMetric(relativeTo: .subheadline) private var markSize = UsageRowMetrics.markSize

    let title: String
    let value: String
    var valueDetail: String?
    var meter: Meter?
    @ViewBuilder let mark: Mark
    @ViewBuilder let detail: Detail
    @ViewBuilder let status: Status

    var body: some View {
        HStack(alignment: .top, spacing: UsageRowMetrics.markSpacing) {
            mark
                .frame(width: markSize, height: markSize)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 8) {
                let stacked = dynamicTypeSize.isAccessibilitySize
                let layout = stacked
                    ? AnyLayout(VStackLayout(alignment: .leading, spacing: 6))
                    : AnyLayout(HStackLayout(alignment: .top, spacing: 12))
                layout {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(title)
                            .font(DesignTokens.rowTitle)
                            .lineLimit(stacked ? 3 : 1)
                        detail
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(stacked ? nil : 1)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    VStack(alignment: stacked ? .leading : .trailing, spacing: 3) {
                        Text(value).font(DesignTokens.rowValue)
                        if let valueDetail {
                            Text(valueDetail).font(.caption).foregroundStyle(.secondary)
                        }
                        status.font(.caption2)
                    }
                    .monospacedDigit()
                    .fixedSize(horizontal: !stacked, vertical: false)
                }
                if let meter {
                    UsageMeter(value: meter.value, maximum: meter.maximum, color: meter.color)
                }
            }
        }
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
        // List separators start at the text column.
        .alignmentGuide(.listRowSeparatorLeading) { [markSize] _ in markSize + UsageRowMetrics.markSpacing }
    }
}
