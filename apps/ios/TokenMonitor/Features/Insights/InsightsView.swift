import SwiftUI

struct InsightsView: View {
    @Environment(TokenMonitorStore.self) private var store

    var body: some View {
        Group {
            if store.stats != nil {
                let history = store.currentHistory
                CardPage {
                    ConnectionStatusNotice(phase: store.connectionNoticePhase, retry: refresh)
                    InsightsLiveSection()
                    AttributionSection()
                    TrendSection(history: history)
                    if let summary = history.summary {
                        PageSection("Lifetime") { LifetimeCard(summary: summary) }
                    }
                    ActivitySection(history: history)
                    SubscriptionPreviewSection()
                }
                .refreshable { await store.refresh() }
            } else {
                HubUnavailableView(page: .insights, phase: store.phase, isRefreshing: store.isRefreshing, refresh: refresh)
            }
        }
        .background(DesignTokens.canvas)
        .rootHeader("Insights")
    }

    private func refresh() {
        Task { await store.refresh() }
    }
}

#if DEBUG
#Preview {
    NavigationStack { InsightsView() }
        .environment(TokenMonitorStore.preview)
        .environment(AppPreferences.preview)
}
#endif
