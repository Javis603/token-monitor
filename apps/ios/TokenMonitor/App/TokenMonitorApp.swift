import SwiftUI

@main
struct TokenMonitorApp: App {
    @State private var store: TokenMonitorStore
    @State private var settings: ConnectionSettings
    @State private var preferences: AppPreferences
    @State private var liveActivityController: LiveActivityController

    private let systemSurfaces: SystemSurfaceCoordinator

    init() {
        let snapshotStore = SharedSnapshotStore()
        let settings = ConnectionSettings()
        _settings = State(initialValue: settings)
        let liveActivityController = LiveActivityController()
        let systemSurfaces = SystemSurfaceCoordinator(
            snapshotStore: snapshotStore,
            liveActivityController: liveActivityController
        )
        self.systemSurfaces = systemSurfaces
        _store = State(initialValue: TokenMonitorStore(systemSurfaces: systemSurfaces))
        _preferences = State(initialValue: AppPreferences(snapshotStore: snapshotStore))
        _liveActivityController = State(initialValue: liveActivityController)
    }

    var body: some Scene {
        WindowGroup {
            AppShellView()
                .environment(store)
                .environment(settings)
                .environment(preferences)
                .environment(liveActivityController)
                .environment(\.locale, preferences.language.locale)
                .preferredColorScheme(preferences.appearance.colorScheme)
                .task {
                    store.configure(settings.configuration)
                }
        }
        .backgroundTask(.appRefresh(SystemSurfaceCoordinator.backgroundTaskIdentifier)) {
            await systemSurfaces.performBackgroundRefresh()
        }
    }
}
