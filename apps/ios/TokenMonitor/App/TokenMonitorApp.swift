import SwiftUI
import WidgetKit

@main
struct TokenMonitorApp: App {
    @State private var store: TokenMonitorStore
    @State private var settings: ConnectionSettings
    @State private var preferences: AppPreferences
    @State private var liveActivityController: LiveActivityController

    private let snapshotStore: SharedSnapshotStore
    private let systemSurfaces: SystemSurfaceCoordinator

    init() {
        let snapshotStore = SharedSnapshotStore()
        let settings = ConnectionSettings()
        _settings = State(initialValue: settings)
        let liveActivityController = LiveActivityController()
        // A push-to-start wake may never display a window. Attach ActivityKit
        // observers immediately so the Hub receives the per-activity token.
        if !LaunchOptions.usesSampleData && !LaunchOptions.has("reload-widgets-only") {
            liveActivityController.configure(settings.configuration)
        }
        let systemSurfaces = SystemSurfaceCoordinator(
            snapshotStore: snapshotStore,
            liveActivityController: liveActivityController
        )
        self.snapshotStore = snapshotStore
        self.systemSurfaces = systemSurfaces
        _store = State(initialValue: Self.makeStore(systemSurfaces: systemSurfaces))
        _preferences = State(initialValue: AppPreferences(snapshotStore: snapshotStore))
        _liveActivityController = State(initialValue: liveActivityController)
    }

    private static func makeStore(systemSurfaces: SystemSurfaceCoordinator) -> TokenMonitorStore {
        #if DEBUG
        if LaunchOptions.usesSampleData { return SampleEnvironment.makeStore() }
        #endif
        return TokenMonitorStore(systemSurfaces: systemSurfaces)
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
                    await start()
                }
        }
        .backgroundTask(.appRefresh(SystemSurfaceCoordinator.backgroundTaskIdentifier)) {
            await systemSurfaces.performBackgroundRefresh()
        }
    }

    private func start() async {
        #if DEBUG
        if LaunchOptions.has("reload-widgets-only") {
            WidgetCenter.shared.reloadAllTimelines()
            return
        }
        if LaunchOptions.usesSampleData {
            await SampleEnvironment.publish(to: snapshotStore, preferences: preferences,
                                            liveActivity: liveActivityController)
            return
        }
        #endif
        store.configure(settings.configuration)
        systemSurfaces.scheduleBackgroundRefresh()
        // Cached usage is not evidence of a running conversation. The first
        // current Hub frame starts or reconciles the activity.
        if !preferences.liveActivityEnabled {
            await liveActivityController.setEnabled(false, snapshot: nil, preferences: preferences.sharedPreferences)
        }
    }
}
