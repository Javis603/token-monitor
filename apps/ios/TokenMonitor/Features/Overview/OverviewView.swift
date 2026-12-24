import SwiftUI

struct OverviewView: View {
    @Environment(AppPreferences.self) private var preferences
    @Environment(TokenMonitorStore.self) private var store
    @Environment(\.scenePhase) private var scenePhase
    @Binding var selectedTab: AppTab
    @State private var showsSectionEditor = false
    @State private var surfaces = SystemSurfaceStatus()

    var body: some View {
        @Bindable var store = store
        Group {
            if store.stats != nil {
                CardPage {
                    ConnectionStatusNotice(phase: store.connectionNoticePhase, retry: refresh)
                    ForEach(sections) { section in
                        view(for: section).id(section.id)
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
                HubUnavailableView(phase: store.phase, isRefreshing: store.isRefreshing, refresh: refresh)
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

    private var sections: [OverviewSection] {
        OverviewSection.ordered(by: preferences.overviewSectionOrder)
            .filter { !preferences.hiddenOverviewSections.contains($0.id) }
    }

    @ViewBuilder private func view(for section: OverviewSection) -> some View {
        switch section {
        case .summary:
            OverviewSummary()
        case .limits:
            LimitPreviewSection { selectedTab = .limits }
        case .sessions:
            SessionsPreviewSection { selectedTab = .sessions }
        case .tools:
            BreakdownPreviewSection(kind: .tool, limit: preferences.homeCount("tool"))
        case .models:
            BreakdownPreviewSection(kind: .model, limit: preferences.homeCount("model"))
        case .devices:
            DevicePreviewSection()
        case .trend:
            TrendPreviewSection { selectedTab = .insights }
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

#Preview {
    @Previewable @State var selectedTab: AppTab = .overview
    NavigationStack { OverviewView(selectedTab: $selectedTab) }
        .environment(TokenMonitorStore.preview)
        .environment(AppPreferences.preview)
        .environment(LiveActivityController())
}
