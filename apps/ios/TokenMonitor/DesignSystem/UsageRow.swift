import SwiftUI

nonisolated enum UsageRowMetrics {
    static let markSize: CGFloat = 20
    static let markSpacing: CGFloat = 12
    static let markColumn = markSize + markSpacing
}

/// The row every usage list shares: a mark, a title over quiet detail lines, a
/// trailing reading, and a meter ranked against the largest row.
struct UsageRow<Mark: View, Detail: View, Status: View, Footer: View>: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @ScaledMetric(relativeTo: .subheadline) private var markSize = UsageRowMetrics.markSize

    let title: String
    let value: String
    let valueDetail: String?
    let meter: UsageMeter?
    let markLabel: Text?
    let mark: Mark
    let detail: Detail
    let status: Status
    let footer: Footer

    init(title: String, value: String, valueDetail: String? = nil, meter: UsageMeter? = nil, markLabel: Text? = nil,
         @ViewBuilder mark: () -> Mark, @ViewBuilder detail: () -> Detail,
         @ViewBuilder status: () -> Status, @ViewBuilder footer: () -> Footer = { EmptyView() }) {
        self.title = title
        self.value = value
        self.valueDetail = valueDetail
        self.meter = meter
        self.markLabel = markLabel
        self.mark = mark()
        self.detail = detail()
        self.status = status()
        self.footer = footer()
    }

    var body: some View {
        HStack(alignment: .top, spacing: UsageRowMetrics.markSpacing) {
            mark
                .frame(width: markSize, height: markSize)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(markLabel ?? Text(verbatim: ""))
                .accessibilityHidden(markLabel == nil)
            VStack(alignment: .leading, spacing: 5) {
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
                footer
                    .font(.caption)
                    .foregroundStyle(.secondary)
                meter?.padding(.top, 3)
            }
        }
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
        // List separators start at the text column.
        .alignmentGuide(.listRowSeparatorLeading) { [markSize] _ in markSize + UsageRowMetrics.markSpacing }
    }
}
