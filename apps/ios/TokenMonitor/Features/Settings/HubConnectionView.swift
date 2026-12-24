import SwiftUI

/// The Hub connection page — URL, secret, Save & Connect, last error.
struct HubConnectionView: View {
    @Environment(ConnectionSettings.self) private var settings
    @Environment(TokenMonitorStore.self) private var store
    @Environment(LiveActivityController.self) private var liveActivity

    var body: some View {
        @Bindable var settings = settings
        PageForm {
            if !settings.savedURLs.isEmpty {
                Section("Saved Hubs") {
                    ForEach(settings.savedURLs, id: \.self) { url in
                        Button {
                            if let config = settings.select(url) {
                                liveActivity.configure(config)
                                store.configure(config)
                            }
                        } label: {
                            HStack {
                                Text(verbatim: url)
                                Spacer()
                                if url == settings.activeURL { Image(systemName: "checkmark") }
                            }
                        }
                    }
                    Button("Add Hub", systemImage: "plus") { settings.addHub() }
                }
            }
            Section {
                VStack(alignment: .leading, spacing: 6) {
                    Text("Hub URL")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    TextField(text: Binding(get: { settings.hubURL }, set: { settings.editURL($0) }), prompt: Text(verbatim: "https://your-hub.example")) {
                        Text("Hub URL")
                    }
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .textContentType(.URL)
                }

                VStack(alignment: .leading, spacing: 6) {
                    Text("Shared secret")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    SecureField("Shared secret", text: $settings.secret)
                        .textContentType(.password)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }

                Button {
                    guard let configuration = settings.save() else { return }
                    liveActivity.configure(configuration)
                    store.configure(configuration)
                } label: {
                    Text("Save & Connect").frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .buttonBorderShape(.capsule)
                .controlSize(.large)
                .listRowInsets(EdgeInsets(top: 10, leading: 16, bottom: 10, trailing: 16))

                if let validationMessage = settings.validationMessage {
                    Label(validationMessage, systemImage: "exclamationmark.triangle.fill")
                        .font(.footnote)
                        .foregroundStyle(DesignTokens.critical)
                }
            } header: {
                Text("Hub Connection")
            } footer: {
                Text(
                    "The iOS app reads your existing Token Monitor Hub. It never runs local collectors."
                )
            }

            Section("Status") {
                LabeledContent("Connection") { ConnectionBadge(phase: store.phase) }
                if let updatedDate = Date.hubTimestamp(from: store.stats?.updatedAt) {
                    LabeledContent("Last update") {
                        AgeText(updatedDate)
                    }
                }
                if case let .failed(message) = store.phase {
                    Label(message, systemImage: "exclamationmark.triangle")
                        .font(.footnote)
                        .foregroundStyle(DesignTokens.critical)
                }
            }

            if let devices = store.stats?.sortedDevices, !devices.isEmpty {
                Section("Devices") {
                    if devices.allSatisfy({ $0.stale != nil }) {
                        LabeledContent("Online") {
                            Text("\(devices.filter { $0.stale == false }.count) / \(devices.count)")
                                .monospacedDigit()
                        }
                    }
                    ForEach(devices) { device in
                        HubDeviceStatusRow(device: device)
                    }
                }
            }
        }
        .formStyle(.grouped)
        .navigationTitle("Hub")
        .navigationBarTitleDisplayMode(.inline)
    }
}
