import SwiftUI

/// Compact discovery rows; each destination owns its full preview and controls.
struct SystemSurfacesSection: View {
    @Environment(AppPreferences.self) private var preferences
    @Environment(LiveActivityController.self) private var liveActivity
    @Environment(\.scenePhase) private var scenePhase
    @State private var surfaces = SystemSurfaceStatus()

    var body: some View {
        Section("Live Activity & Widgets") {
            NavigationLink(value: AppRoute.liveActivity) {
                SettingsLabel(title: "Live Activity", detail: Text("Dynamic Island & Lock Screen"),
                              systemImage: "platter.filled.bottom.and.arrow.down.iphone", tint: Color(red: 0.28, green: 0.7, blue: 0.4)) {
                    Text(liveStatus)
                        .foregroundStyle(hasLiveError ? DesignTokens.critical : Color.secondary)
                }
            }
            .task {
                liveActivity.refreshStatus()
                await surfaces.refresh()
            }
            .onChange(of: scenePhase) { _, phase in
                if phase == .active {
                    liveActivity.refreshStatus()
                    Task { await surfaces.refresh() }
                }
            }

            NavigationLink(value: AppRoute.widgets) {
                SettingsLabel(title: "Widgets", detail: Text("Home Screen & Lock Screen"),
                              systemImage: "widget.small.badge.plus", tint: Color(red: 0.62, green: 0.4, blue: 0.92)) {
                    widgetCountValue
                }
            }
        }
    }

    private var hasLiveError: Bool {
        preferences.liveActivityEnabled && liveActivity.errorMessage != nil
    }

    private var liveStatus: LocalizedStringKey {
        guard preferences.liveActivityEnabled else { return "Off" }
        if hasLiveError { return "Error" }
        return liveActivity.isActive ? "Active" : "Waiting"
    }

    @ViewBuilder
    private var widgetCountValue: some View {
        if let count = surfaces.widgetCount {
            if count == 0 {
                Text("None")
            } else {
                Text("\(count) widgets")
            }
        } else {
            Text(verbatim: "—").accessibilityLabel(Text("Unknown"))
        }
    }
}
