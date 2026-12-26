import SwiftUI

/// Normal tab switches preserve each stack. A link requests a specific destination.
struct AppNavigation {
    var selectedTab: AppTab = .overview
    var paths: [AppTab: [AppRoute]] = [:]

    mutating func open(_ tab: AppTab) {
        paths[tab] = []
        selectedTab = tab
    }
}

struct AppShellView: View {
    @Environment(TokenMonitorStore.self) private var store
    @Environment(\.scenePhase) private var scenePhase
    @State private var navigation = AppNavigation(
        selectedTab: LaunchOptions.value("sample-tab").flatMap(AppTab.init(rawValue:)) ?? .overview
    )

    var body: some View {
        TabView(selection: $navigation.selectedTab) {
            ForEach(AppTab.allCases) { tab in
                Tab(value: tab) {
                    NavigationStack(path: path(for: tab)) {
                        root(of: tab)
                            .navigationDestination(for: AppRoute.self) { $0.destination }
                    }
                } label: {
                    Label(tab.title, image: tab.image).labelStyle(.iconOnly)
                }
            }
        }
        .tint(DesignTokens.accent)
        .sensoryFeedback(.selection, trigger: navigation.selectedTab) { _, _ in scenePhase == .active }
        .task(id: store.rangeRequest(.today)) { await store.loadRange(.today) }
        .task(id: store.rangeRequest(.month)) { await store.loadRange(.month) }
        .task(id: store.selectedPeriod.isFixed ? store.rangeRequest(store.selectedPeriod) : nil) {
            if store.selectedPeriod.isFixed { await store.loadRange(store.selectedPeriod) }
        }
        .task {
            if let route = LaunchOptions.value("sample-route").flatMap(AppRoute.init(sampleName:)) {
                navigation.paths[navigation.selectedTab] = [route]
            }
        }
        .onOpenURL { url in
            guard let tab = AppTab(url: url) else { return }
            if tab == .sessions, url.path == "/live" { store.selectedPeriod = .today }
            navigation.open(tab)
        }
        .onChange(of: scenePhase) { _, phase in
            switch phase {
            case .active:
                store.isInBackground = false
                Task { await store.refresh() }
            case .background:
                store.isInBackground = true
                refreshBeforeSuspension()
            default:
                break
            }
        }
    }

    @ViewBuilder private func root(of tab: AppTab) -> some View {
        switch tab {
        case .overview: OverviewView(navigation: $navigation)
        case .limits: LimitsView()
        case .sessions: SessionsView()
        case .insights: InsightsView()
        case .settings: SettingsView()
        }
    }

    private func path(for tab: AppTab) -> Binding<[AppRoute]> {
        Binding { navigation.paths[tab] ?? [] } set: { navigation.paths[tab] = $0 }
    }

    /// One last fetch and Live Activity update while the system still grants
    /// time; remote pushes take over afterwards. An unreachable Hub outlasts
    /// that time, and the system ends an app whose task has not finished.
    private func refreshBeforeSuspension() {
        let refresh = Task { await store.refresh() }
        let taskID = UIApplication.shared.beginBackgroundTask { refresh.cancel() }
        Task {
            await refresh.value
            UIApplication.shared.endBackgroundTask(taskID)
        }
    }
}
