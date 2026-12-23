import SwiftUI

struct BreakdownPreviewSection: View {
    @Environment(TokenMonitorStore.self) private var store
    let kind: BreakdownKind
    let limit: Int

    var body: some View {
        PageSection(kind.title, route: kind == .tool ? .tools : .models) {
            let period = store.currentPeriod
            let entries = Array(kind.entries(in: period).prefix(limit))
            if entries.isEmpty {
                CardPlaceholder(title: "No breakdown available", systemImage: "chart.bar.xaxis")
            } else {
                let maximum = UsageRowPresentation.maximum(entries.map(\.value))
                CardRows(items: entries) {
                    BreakdownRow(kind: kind, entry: $0, total: period.totalTokens, maximum: maximum)
                }
            }
        }
    }
}
