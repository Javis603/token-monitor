import SwiftUI

struct OverviewView: View {
    @Environment(TokenMonitorStore.self) private var store
    @Binding var selectedTab: AppTab

    var body: some View {
        if store.stats != nil {
            UsageDashboardView()
        } else {
            OverviewUnavailableView(
                phase: store.phase,
                isRefreshing: store.isRefreshing,
                refresh: { Task { await store.refresh() } },
                openSettings: { selectedTab = .settings }
            )
            .padding(DesignTokens.screenPadding)
            .navigationTitle("Usage Dashboard")
            .toolbar { AppNavigationItems() }
            .navigationBarTitleDisplayMode(.inline)
            .background { AppBackground() }
        }
    }
}

#Preview {
    NavigationStack {
        OverviewView(selectedTab: .constant(.overview))
            .environment(TokenMonitorStore.preview)
            .environment(AppPreferences.preview)
    }
}
