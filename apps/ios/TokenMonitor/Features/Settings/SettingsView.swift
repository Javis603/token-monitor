import SwiftUI

struct SettingsView: View {
    @Environment(ConnectionSettings.self) private var settings
    @Environment(TokenMonitorStore.self) private var store
    @Environment(AppPreferences.self) private var preferences

    var body: some View {
        PageForm {
            Section {
                NavigationLink(value: AppRoute.hub) {
                    SettingsLabel(title: "Hub", detail: hubHost, systemImage: "network", tint: .blue) {
                        ConnectionBadge(phase: store.phase).fixedSize()
                    }
                }
            }
            SystemSurfacesSection()
            Section("Customize") {
                NavigationLink {
                    AppearanceSettingsView()
                } label: {
                    SettingsLabel(title: "Appearance", systemImage: "circle.lefthalf.filled", tint: .indigo) {
                        Text(preferences.appearance.title)
                    }
                }
                NavigationLink {
                    RegionSettingsView()
                } label: {
                    SettingsLabel(title: "Language & Region", systemImage: "globe", tint: .cyan) {
                        Text(verbatim: preferences.currency.rawValue)
                    }
                }
                NavigationLink {
                    OverviewSettingsView()
                } label: {
                    SettingsLabel("Overview", systemImage: "house.fill", tint: .orange)
                }
                NavigationLink {
                    LimitProviderOrderEditor()
                } label: {
                    SettingsLabel("AI Limits", systemImage: "gauge.with.needle", tint: .teal)
                }
            }
            Section("Information") {
                NavigationLink {
                    PrivacySettingsView()
                } label: {
                    SettingsLabel("Privacy", systemImage: "lock.shield.fill", tint: .blue)
                }
                NavigationLink {
                    AboutView()
                } label: {
                    SettingsLabel(title: "About", systemImage: "info.circle.fill", tint: .gray) {
                        Text(verbatim: AboutView.version)
                    }
                }
            }
        }
        .formStyle(.grouped)
        .contentMargins(.top, 8, for: .scrollContent)
        .navigationTitle("Settings")
        .toolbarTitleDisplayMode(.inlineLarge)
    }

    private var hubHost: Text {
        let url = settings.activeURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !url.isEmpty else { return Text(LaunchOptions.usesSampleData ? "Sample data" : "Not configured") }
        return Text(verbatim: URL(string: url)?.host() ?? url)
    }
}

#Preview {
    NavigationStack { SettingsView() }
        .environment(TokenMonitorStore.preview)
        .environment(ConnectionSettings.preview)
        .environment(AppPreferences.preview)
        .environment(LiveActivityController())
}
