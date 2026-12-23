import SwiftUI

/// Live Activity customizer: a stage previewing each surface, the appearance
/// choices for the one on stage, and the data it reads. Previews and tiles
/// render the same shared views the widget extension draws.
struct LiveActivityCustomizerView: View {
    @Environment(AppPreferences.self) private var preferences
    @Environment(TokenMonitorStore.self) private var store
    @Environment(LiveActivityController.self) private var liveActivity

    @State private var surface = LaunchOptions.value("sample-customizer-page")
        .flatMap(LiveActivitySurface.init(sampleName:)) ?? .compact
    @State private var slot = LiveActivitySlot.leading
    @State private var editing = false
    @State private var updating = false

    private let snapshotStore = SharedSnapshotStore()

    var body: some View {
        @Bindable var preferences = preferences
        let context = previewContext
        CardPage {
            LiveActivityStage(context: context, layout: $preferences.liveLayout,
                              surface: $surface, slot: $slot) { editing = true }
            controls
            presentationMode
            if preferences.liveLayout.mode == .custom {
                LiveActivityGallery(context: context, layout: $preferences.liveLayout,
                                    surface: surface, slot: slot) { editing = true }
                dataControls
            }
        }
        .navigationTitle("Live Activity")
        .navigationBarTitleDisplayMode(.inline)
        .sheet(isPresented: $editing) {
            sourceSheet
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
        }
        .onChange(of: preferences.liveActivityEnabled) { _, enabled in
            Task { await setEnabled(enabled) }
        }
        .onChange(of: preferences.liveLayout) { _, _ in
            Task { await refresh() }
        }
        .onChange(of: dataSignature) { _, _ in
            Task { await refresh() }
        }
        .sensoryFeedback(.selection, trigger: surface)
        .sensoryFeedback(.selection, trigger: slot)
    }

    /// Data choices re-push the running activity; layout changes only re-render,
    /// since the extension reads them locally.
    private var dataSignature: String {
        [preferences.currency.rawValue, preferences.language.rawValue].joined(separator: "|")
    }

    private var presentationMode: some View {
        @Bindable var preferences = preferences
        return SurfaceCard {
            VStack(alignment: .leading, spacing: 12) {
                Picker("Presentation", selection: $preferences.liveLayout.mode) {
                    Text("Automatic").tag(LiveActivityLayout.Mode.automatic)
                    Text("Custom").tag(LiveActivityLayout.Mode.custom)
                }
                .pickerStyle(.segmented)
                if preferences.liveLayout.mode == .automatic {
                    Text("Shows active sessions first, low quota alerts next, and today's usage when idle.")
                        .font(.footnote).foregroundStyle(.secondary)
                }
            }
        }
    }

    // MARK: - Preview data

    /// Preview-only sample fallback. Operational publication never uses it.
    private var previewContext: ActivityContext {
        var state = LiveActivityController.contentState(
            snapshot: previewSnapshot(),
            preferences: preferences.sharedPreferences
        )
        if LaunchOptions.has("sample-live-single") {
            state.agents = .init(running: 1, clients: ["codex"])
        }
        if store.stats == nil, state.agents.running == 0 {
            state.agents = .init(running: 2, clients: ["claude", "codex"])
        }
        return ActivityContext(
            state: state,
            preferences: preferences.sharedPreferences,
            isStale: state.sourceStale == true
        )
    }

    private var operationalSnapshot: TokenMonitorSharedPayload.Snapshot? {
        store.systemSurfaceSnapshot(limitProviderOrder: preferences.limitProviderOrder,
                                    hiddenLimitProviders: preferences.hiddenLimitProviders)
    }

    private func previewSnapshot() -> TokenMonitorSharedPayload.Snapshot {
        .make(stats: store.stats ?? .sample, history: store.stats == nil ? .sample : store.currentHistory,
              limitProviderOrder: preferences.limitProviderOrder,
              hiddenLimitProviders: preferences.hiddenLimitProviders)
    }

    // MARK: - Controls

    private var controls: some View {
        SurfaceCard {
            @Bindable var preferences = preferences
            VStack(alignment: .leading, spacing: 12) {
                Toggle(isOn: $preferences.liveActivityEnabled) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Enable Live Activity")
                        if preferences.liveActivityEnabled {
                            statusLine.font(.footnote)
                        }
                    }
                }
                if preferences.liveActivityEnabled {
                    Divider()
                    Button("Update now", systemImage: "arrow.clockwise") {
                        Task { await updateNow() }
                    }
                    .disabled(updating || store.stats == nil)
                }
            }
        }
    }

    @ViewBuilder
    private var statusLine: some View {
        if liveActivity.remoteUpdatesEnabled {
            Text("Remote push active").foregroundStyle(.secondary)
        } else if let error = liveActivity.errorMessage {
            Text(error).foregroundStyle(DesignTokens.critical)
        } else if let message = liveActivity.remoteUpdateMessage {
            Text(message).foregroundStyle(.secondary)
        } else {
            Text("Updating locally").foregroundStyle(.secondary)
        }
    }

    /// The active surface's data controls stay in the page, beside its
    /// appearance choices. Editing the miniature preview is optional.
    private var dataControls: some View {
        SurfaceCard {
            VStack(alignment: .leading, spacing: 12) {
                if surface == .compact {
                    Picker("Side", selection: $slot) {
                        Text("Left").tag(LiveActivitySlot.leading)
                        Text("Right").tag(LiveActivitySlot.trailing)
                    }
                    .pickerStyle(.segmented)
                }
                Text(sourceTitle).font(.headline)
                if sourceNeeds.any {
                    LiveActivitySourceFields(source: sourceBinding, needs: sourceNeeds)
                        .pickerStyle(.menu)
                } else {
                    Text("This appearance has no data options.")
                        .font(.subheadline).foregroundStyle(.secondary)
                }
            }
        }
    }

    // MARK: - Data source

    private var sourceNeeds: LiveActivitySourceNeeds {
        preferences.liveLayout.sourceNeeds(for: surface, slot: slot)
    }

    private var sourceBinding: Binding<ActivitySource> {
        @Bindable var preferences = preferences
        return $preferences.liveLayout[sourceFor: surface, slot]
    }

    private var sourceTitle: LocalizedStringKey {
        switch surface {
        case .compact: slot == .leading ? "Left side data" : "Right side data"
        case .minimal: "Minimal data"
        case .expanded: "Expanded data"
        case .lockScreen: "Lock Screen data"
        }
    }

    private var sourceSheet: some View {
        NavigationStack {
            Form { LiveActivitySourceFields(source: sourceBinding, needs: sourceNeeds) }
                .navigationTitle(sourceTitle)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Done") { editing = false }
                    }
                }
        }
    }

    // MARK: - Applying

    private func setEnabled(_ enabled: Bool) async {
        await liveActivity.setEnabled(
            enabled,
            snapshot: operationalSnapshot,
            preferences: preferences.sharedPreferences
        )
    }

    private func refresh() async {
        guard preferences.liveActivityEnabled, let snapshot = operationalSnapshot else { return }
        await liveActivity.update(
            snapshot: snapshot,
            preferences: preferences.sharedPreferences
        )
    }

    private func updateNow() async {
        updating = true
        defer { updating = false }
        await store.refresh()
        if let snapshot = try? snapshotStore.load().snapshot {
            await liveActivity.update(
                snapshot: snapshot,
                preferences: preferences.sharedPreferences
            )
        } else {
            await refresh()
        }
    }
}

#Preview {
    NavigationStack {
        LiveActivityCustomizerView()
            .environment(TokenMonitorStore.preview)
            .environment(AppPreferences.preview)
            .environment(LiveActivityController())
    }
}
