import SwiftUI

struct LiveActivitySettingsView: View {
    @Environment(AppPreferences.self) private var preferences
    @Environment(TokenMonitorStore.self) private var store
    @Environment(LiveActivityController.self) private var liveActivity
    @State private var surface = LaunchOptions.value("sample-activity-surface")
        .flatMap(LiveActivitySurface.init(sampleName:)) ?? .expanded

    var body: some View {
        let state = realPreview
        let context = preview(state)
        CardPage {
            VStack(spacing: 0) {
                LiveActivityStage(context: context, surface: $surface)
                if state == nil {
                    Text("Sample data").font(.caption).foregroundStyle(.secondary)
                }
            }
            trackingControls
            privacyControls
        }
        .navigationTitle("Live Activity")
        .navigationBarTitleDisplayMode(.inline)
        .onChange(of: preferences.liveActivityEnabled) { Task { await apply() } }
        .onChange(of: preferences.showSessionNames) {
            if preferences.liveActivityEnabled { Task { await apply() } }
        }
        .sensoryFeedback(.selection, trigger: surface)
    }

    private var trackingControls: some View {
        @Bindable var preferences = preferences
        return SurfaceCard {
            VStack(alignment: .leading, spacing: 12) {
                Toggle("Enable Live Activity", isOn: $preferences.liveActivityEnabled)
                Text("Live Activity starts when the app is open and ends when all sessions stop. With APNs, your Hub can also start it in the background and notify you.")
                    .font(.footnote).foregroundStyle(.secondary)
                if preferences.liveActivityEnabled {
                    statusLine.font(.footnote)
                    Divider()
                    Button("Update now", systemImage: "arrow.clockwise") {
                        Task { await updateNow() }
                    }
                    .disabled(!liveActivity.activitiesAllowed || store.isRefreshing || store.stats == nil)
                }
            }
        }
    }

    private var privacyControls: some View {
        @Bindable var preferences = preferences
        return SurfaceCard {
            VStack(alignment: .leading, spacing: 8) {
                Toggle("Show session titles and projects", isOn: $preferences.showSessionNames)
                Text("Names can appear on the Lock Screen and Dynamic Island. Remote updates send them through Apple’s push service.")
                    .font(.footnote).foregroundStyle(.secondary)
            }
        }
    }

    private func updateNow() async {
        await store.refresh()
        await liveActivity.update(snapshot: operationalSnapshot, preferences: preferences.sharedPreferences,
                                  userInitiated: true)
    }

    private var operationalSnapshot: TokenMonitorSharedPayload.Snapshot? {
        store.systemSurfaceSnapshot(limitProviderOrder: preferences.limitProviderOrder,
                                    hiddenLimitProviders: preferences.hiddenLimitProviders,
                                    showSessionNames: preferences.showSessionNames)
    }

    private func apply() async {
        await liveActivity.setEnabled(preferences.liveActivityEnabled, snapshot: operationalSnapshot,
                                      preferences: preferences.sharedPreferences)
    }

    @ViewBuilder private var statusLine: some View {
        if !liveActivity.activitiesAllowed {
            Text("Allow Live Activities in iOS Settings.").foregroundStyle(.secondary)
        } else if let error = liveActivity.errorMessage {
            Text(error).foregroundStyle(DesignTokens.critical)
        } else if !liveActivity.isActive {
            if liveActivity.automaticStartEnabled {
                Text("Automatic start configured").foregroundStyle(.secondary)
            } else {
                Text("Session tracking can only start while the app is open.").foregroundStyle(.secondary)
            }
        } else if liveActivity.remoteUpdatesEnabled {
            Text("Remote push active").foregroundStyle(.secondary)
        } else if let message = liveActivity.remoteUpdateMessage {
            Text(message).foregroundStyle(.secondary)
        } else {
            Text("Updating locally").foregroundStyle(.secondary)
        }
    }

    /// The example never enters publication or registration.
    private var realPreview: ActivityState? {
        guard let snapshot = operationalSnapshot else { return nil }
        let state = LiveActivityController.contentState(snapshot: snapshot, preferences: preferences.sharedPreferences)
        guard state.agents.count > 0, state.isReliable else { return nil }
        return state
    }

    private func preview(_ real: ActivityState?) -> ActivityContext {
        let state = real ?? ActivityState(updatedAt: .now, agents: .init(
            running: 4, clients: ["codex", "claude", "gemini"], waiting: 1, rows: [
                .init(client: "codex", waiting: true, title: "Review release notes", project: "Desktop"),
                .init(client: "claude", waiting: false, title: "Refine the dashboard", project: "Token Monitor"),
                .init(client: "gemini", waiting: false, title: "Profile cold starts", project: "Mobile"),
                .init(client: "codex", waiting: false, title: "Update snapshot tests", project: "Web"),
                .init(client: "claude", waiting: false, title: "Check translations", project: "Desktop")
            ]))
        return ActivityContext(state: state, preferences: preferences.sharedPreferences, isStale: false)
    }
}
