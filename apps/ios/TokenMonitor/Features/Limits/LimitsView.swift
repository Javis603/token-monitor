import SwiftUI

struct LimitsView: View {
    @Environment(AppPreferences.self) private var preferences
    @Environment(TokenMonitorStore.self) private var store
    @Environment(\.locale) private var locale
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
                            footer(groups.flatMap(\.accounts))
                        }
                    }
                }
                .refreshable { await store.refresh() }
            } else {
                HubUnavailableView(phase: store.phase, isRefreshing: store.isRefreshing, refresh: refresh)
            }
        }
        .background(DesignTokens.canvas)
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

    private func footer(_ accounts: [LimitProvider]) -> some View {
        TimelineView(.periodic(from: .now, by: 60)) { timeline in
            VStack(alignment: .leading, spacing: 4) {
                if let newest = accounts.compactMap({ Date.hubTimestamp(from: $0.updatedAt) }).max() {
                    Text(verbatim: newest.updateDescription(relativeTo: timeline.date, locale: locale))
                }
                if accounts.contains(where: { $0.displayWindows.contains { $0.paceRemainingPercent(now: timeline.date) != nil } }) {
                    Text("The mark on a bar is where an even pace would be. A shorter bar is running fast.")
                }
            }
        }
        .font(.footnote)
        .foregroundStyle(.secondary)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, DesignTokens.cardPadding)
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
