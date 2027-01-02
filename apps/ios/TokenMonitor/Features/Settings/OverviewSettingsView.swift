import SwiftUI

/// Everything that shapes the Overview: which blocks, in what order, how long.
struct OverviewSettingsView: View {
    @Environment(AppPreferences.self) private var preferences

    var body: some View {
        @Bindable var preferences = preferences
        PageList {
            Section {
                ForEach(sections) { section in
                    Toggle(isOn: visibility(of: section)) {
                        Label(section.title, systemImage: section.symbol)
                            .foregroundStyle(.primary)
                    }
                }
                .onMove { source, destination in
                    var reordered = sections
                    reordered.move(fromOffsets: source, toOffset: destination)
                    preferences.overviewSectionOrder = reordered.map(\.id)
                }
            } header: {
                Text("Sections")
            } footer: {
                Text("Touch and hold a section to move it.")
            }
            Section {
                count("AI Limits", value: $preferences.homeLimitCount, in: 1...8)
                count("Sessions", module: "session")
                count("Tools", module: "tool")
                count("Models", module: "model")
                count("Devices", module: "device")
            } header: {
                Text("Rows shown")
            } footer: {
                Text("Running and waiting sessions remain visible beyond this count.")
            }
            Section {
                Toggle("Live speed", isOn: $preferences.showsLiveTokenRate)
            } footer: {
                Text("Show new timed output near the top of Overview. The rate returns to a dash when updates stop.")
            }
            Section {
                Button("Reset Overview layout") {
                    preferences.overviewSectionOrder = []
                    preferences.hiddenOverviewSections = []
                }
                .disabled(preferences.overviewSectionOrder.isEmpty && preferences.hiddenOverviewSections.isEmpty)
            }
        }
        .navigationTitle("Customize Overview")
        .navigationBarTitleDisplayMode(.inline)
    }

    private var sections: [OverviewSection] { OverviewSection.ordered(by: preferences.overviewSectionOrder) }

    private func visibility(of section: OverviewSection) -> Binding<Bool> {
        Binding {
            !preferences.hiddenOverviewSections.contains(section.id)
        } set: { visible in
            if visible {
                preferences.hiddenOverviewSections.remove(section.id)
            } else {
                preferences.hiddenOverviewSections.insert(section.id)
            }
        }
    }

    private func count(_ title: LocalizedStringKey, module: String) -> some View {
        count(title, value: Binding { preferences.homeCount(module) } set: { preferences.setHomeCount($0, for: module) }, in: 1...50)
    }

    private func count(_ title: LocalizedStringKey, value: Binding<Int>, in range: ClosedRange<Int>) -> some View {
        Stepper(value: value, in: range) {
            LabeledContent(title) { Text(value.wrappedValue, format: .number).monospacedDigit() }
        }
    }
}
