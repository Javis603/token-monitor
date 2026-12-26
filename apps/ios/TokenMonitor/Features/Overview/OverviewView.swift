import SwiftUI

struct OverviewView: View {
    @Environment(AppPreferences.self) private var preferences
    @Environment(TokenMonitorStore.self) private var store
    @Environment(\.scenePhase) private var scenePhase
    @Binding var navigation: AppNavigation
    @State private var showsSectionEditor = false
    @State private var surfaces = SystemSurfaceStatus()

    var body: some View {
        @Bindable var store = store
        Group {
            if store.stats != nil {
                CardPage {
                    ConnectionStatusNotice(phase: store.connectionNoticePhase, retry: refresh)
                    if !sections.isEmpty, !sections.contains(.summary) {
                        PeriodVariantMenu(selection: $store.selectedPeriod)
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 4)
                    }
                    ForEach(sections) { section in
                        view(for: section)
                    }
                    if sections.isEmpty { emptyPage }
                    SystemSurfacesHint(widgetCount: surfaces.widgetCount)
                    if !sections.isEmpty {
                        Button("Customize Overview") { showsSectionEditor = true }
                            .buttonStyle(.bordered)
                            .buttonBorderShape(.capsule)
                            .font(.subheadline)
                            .foregroundStyle(.primary)
                            .tint(.gray)
                            .frame(maxWidth: .infinity)
                    }
                }
                .refreshable { await store.refresh() }
            } else {
                HubUnavailableView(page: .overview, phase: store.phase, isRefreshing: store.isRefreshing, refresh: refresh)
            }
        }
        .background(DesignTokens.canvas)
        .rootHeader("Overview", mark: "Σ.") {
            if store.stats != nil {
                ToolbarItem { PeriodPicker(selection: $store.selectedPeriod) }
                    .sharedBackgroundVisibility(.hidden)
            }
        }
        .task { await surfaces.refresh() }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { Task { await surfaces.refresh() } }
        }
        .sheet(isPresented: $showsSectionEditor) {
            NavigationStack {
                OverviewSettingsView()
                    .toolbar {
                        ToolbarItem(placement: .confirmationAction) {
                            Button("Done", role: .confirm) { showsSectionEditor = false }
                        }
                    }
            }
        }
    }

    private var sections: [OverviewSection] { preferences.visibleOverviewSections }

    @ViewBuilder private func view(for section: OverviewSection) -> some View {
        switch section {
        case .summary:
            OverviewSummary()
        case .limits:
            LimitPreviewSection { navigation.open(.limits) }
        case .sessions:
            SessionsPreviewSection { navigation.open(.sessions) }
        case .tools:
            BreakdownPreviewSection(kind: .tool, limit: preferences.homeCount("tool"))
        case .models:
            BreakdownPreviewSection(kind: .model, limit: preferences.homeCount("model"))
        case .devices:
            DevicePreviewSection()
        case .trend:
            TrendPreviewSection()
        }
    }

    private var emptyPage: some View {
        ContentUnavailableView {
            Label("No Overview sections", systemImage: "square.grid.2x2")
        } description: {
            Text("Choose the sections you want to see.")
        } actions: {
            Button("Customize Overview") { showsSectionEditor = true }
                .buttonStyle(.borderedProminent)
        }
        .padding(.vertical, 24)
    }

    private func refresh() {
        Task { await store.refresh() }
    }
}

#if DEBUG
#Preview {
    @Previewable @State var navigation = AppNavigation()
    NavigationStack { OverviewView(navigation: $navigation) }
        .environment(TokenMonitorStore.preview)
        .environment(AppPreferences.preview)
        .environment(LiveActivityController())
}
#endif
