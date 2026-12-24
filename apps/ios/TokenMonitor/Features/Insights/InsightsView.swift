import SwiftUI

struct InsightsView: View {
    @Environment(AppPreferences.self) private var preferences
    @Environment(TokenMonitorStore.self) private var store
    /// Inner width of the Activity card, so the heatmap can fill it flush.
    @State private var heatmapWidth = 0.0

    var body: some View {
        Group {
            if store.stats != nil {
                let history = store.currentHistory
                CardPage {
                    ConnectionStatusNotice(phase: store.connectionNoticePhase, retry: refresh)
                    LiveFlowSection()
                    PageSection("Lifetime") { LifetimeCard(summary: history.summary) }
                    PageSection("Activity") { activity(history) }
                    PageSection("Trend") { TrendCard(history: history) }.id("trend")
                    PageSection("Explore") { links }
                    PageSection("Monthly history") { MonthlyHistoryCard(months: history.monthly ?? []) }.id("monthly-history")
                }
                .refreshable { await store.refresh() }
            } else {
                HubUnavailableView(page: .insights, phase: store.phase, isRefreshing: store.isRefreshing, refresh: refresh)
            }
        }
        .background(DesignTokens.canvas)
        .rootHeader("Insights")
    }

    private func activity(_ history: UsageHistory) -> some View {
        SurfaceCard {
            ActivityHeatmap(
                model: .make(days: history.daily ?? [], metric: .tokens,
                             weekCount: HeatmapModel.columnCount(forWidth: heatmapWidth)),
                metric: .tokens,
                currency: preferences.currency
            )
            .onGeometryChange(for: Double.self) { $0.size.width } action: { heatmapWidth = $0 }
        }
    }

    private var links: some View {
        CardRows(items: InsightLink.all) { link in
            NavigationLink(value: link.route) {
                HStack(spacing: UsageRowMetrics.markSpacing) {
                    Image(systemName: link.systemImage)
                        .foregroundStyle(.secondary)
                        .frame(width: UsageRowMetrics.markSize)
                    Text(link.title)
                    Spacer()
                    Image(systemName: "chevron.right")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(.tertiary)
                }
                .padding(.vertical, 2)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
        }
    }

    private func refresh() {
        Task { await store.refresh() }
    }
}

private struct InsightLink: Identifiable {
    let title: LocalizedStringKey
    let systemImage: String
    let route: AppRoute
    var id: AppRoute { route }

    static let all = [
        InsightLink(title: "Projects", systemImage: "folder", route: .projects),
        InsightLink(title: "Tools", systemImage: "terminal", route: .tools),
        InsightLink(title: "Models", systemImage: "cpu", route: .models),
        InsightLink(title: "Devices", systemImage: "desktopcomputer", route: .devices),
        InsightLink(title: "Subscriptions", systemImage: "creditcard", route: .subscriptions)
    ]
}

#Preview {
    NavigationStack { InsightsView() }
        .environment(TokenMonitorStore.preview)
        .environment(AppPreferences.preview)
}
