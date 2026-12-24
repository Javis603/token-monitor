import SwiftUI

struct PrivacySettingsView: View {
    @Environment(AppPreferences.self) private var preferences

    var body: some View {
        @Bindable var preferences = preferences
        PageForm {
            Section {
                Toggle("Mask account emails", isOn: $preferences.masksAccountEmails)
            } footer: {
                Text("Hide parts of account email addresses when displaying limits in the app.")
            }
            Section("Data protection") {
                Label("The shared secret is stored in the iOS Keychain.", systemImage: "key")
                Label("Widgets receive only a versioned, privacy-safe usage snapshot.", systemImage: "square.grid.2x2")
                Label("Provider credentials stay on your reporting devices.", systemImage: "lock.shield")
            }
        }
        .navigationTitle("Privacy")
        .navigationBarTitleDisplayMode(.inline)
    }
}
