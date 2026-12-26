import SwiftUI

struct AboutView: View {
    static let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "—"
    private static let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "—"
    private static let project = URL(string: "https://github.com/Javis603/token-monitor")!

    var body: some View {
        PageForm {
            Section {
                LabeledContent("Version", value: Self.version)
                LabeledContent("Build", value: Self.build)
                LabeledContent("Data source", value: "Token Monitor Hub")
            }
            Section("Support") {
                Link(destination: Self.project) { Label("Project website", systemImage: "safari") }
                Link(destination: Self.project.appending(path: "issues")) {
                    Label("Report an issue", systemImage: "exclamationmark.bubble")
                }
            }
        }
        .navigationTitle("About")
        .navigationBarTitleDisplayMode(.inline)
    }
}
