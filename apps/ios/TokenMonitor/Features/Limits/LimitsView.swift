import SwiftUI

struct LimitsView: View {
    @Environment(AppPreferences.self) private var preferences
    @Environment(TokenMonitorStore.self) private var store
    @State private var showsEditor = LaunchOptions.has("sample-limits-editor")

    var body: some View {
        Group {
            if let stats = store.stats {
                let groups = LimitProviderGroup.grouped(
                    stats.orderedLimits(order: preferences.limitProviderOrder, hidden: preferences.hiddenLimitProviders)
                )
                CardPage {
                    ConnectionStatusNotice(phase: store.connectionNoticePhase, retry: refresh)
                    if groups.isEmpty {
                        emptyState(allHidden: !(stats.limits?.providers ?? []).isEmpty)
                    } else {
                        VStack(spacing: 12) {
                            ForEach(groups) { group in
                                SurfaceCard { ProviderLimitCard(providers: group.accounts) }.id(group.id)
                            }
                        }
                    }
                }
                .refreshable { await store.refresh() }
            } else {
                HubUnavailableView(phase: store.phase, isRefreshing: store.isRefreshing, refresh: refresh)
            }
        }
        .background(PageBackdrop())
        .navigationTitle("AI Limits")
        .toolbarTitleDisplayMode(.inlineLarge)
        .toolbar {
            if store.stats != nil {
                ToolbarItem {
                    Button("Customize AI Limits", systemImage: "slider.horizontal.3") { showsEditor = true }
                }
            }
        }
        .sheet(isPresented: $showsEditor) {
            NavigationStack {
                LimitProviderOrderEditor()
                    .toolbar {
                        ToolbarItem(placement: .confirmationAction) {
                            Button("Done") { showsEditor = false }
                        }
                    }
            }
        }
    }

    private func emptyState(allHidden: Bool) -> some View {
        ContentUnavailableView {
            Label(allHidden ? "All AI Limits Hidden" : "No AI Limits", systemImage: "gauge.open.with.lines.needle.33percent")
        } description: {
            Text(allHidden
                ? "Choose which providers to show."
                : "Enable AI Tool Limits on a reporting device. Provider credentials never need to be stored on this iPhone.")
        } actions: {
            if allHidden { Button("Customize AI Limits") { showsEditor = true } }
        }
        .padding(.vertical, 48)
    }

    private func refresh() {
        Task { await store.refresh() }
    }
}

#Preview {
    NavigationStack { LimitsView() }
        .environment(TokenMonitorStore.preview)
        .environment(AppPreferences.preview)
}
