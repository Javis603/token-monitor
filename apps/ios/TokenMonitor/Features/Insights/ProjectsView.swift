import SwiftUI

struct ProjectsView: View {
    @Environment(TokenMonitorStore.self) private var store

    var body: some View {
        @Bindable var store = store
        let projects = ProjectEntry.ranked(store.currentPeriod.projects ?? [:])
        let maximum = UsageRowPresentation.maximum(projects.map(\.usage.tokens))
        PageList {
            Section {
                ForEach(projects) { project in
                    NavigationLink(value: AppRoute.project(project.id)) {
                        UsageRow(
                            title: project.usage.label,
                            value: MetricFormatter.exactTokens(project.usage.tokens),
                            meter: .init(value: project.usage.tokens, maximum: maximum, color: DesignTokens.usage)
                        ) {
                            Image(systemName: "folder").foregroundStyle(.secondary)
                        } detail: {
                            Text(verbatim: project.tools)
                        } status: {
                            EmptyView()
                        }
                    }
                    .navigationLinkIndicatorVisibility(.hidden)
                }
            } header: {
                PeriodSectionHeader(store: store)
            } footer: {
                if !projects.isEmpty, incomplete { Text("Project details may be incomplete.") }
            }
        }
        .overlay {
            if projects.isEmpty { ContentUnavailableView("No project data", systemImage: "folder") }
        }
        .task(id: store.projectRevisions) { await store.loadProjectPages() }
        .refreshable {
            await store.refresh()
            await store.loadProjectPages()
        }
        .periodBar(selection: $store.selectedPeriod)
        .navigationTitle("Projects")
        .navigationBarTitleDisplayMode(.inline)
    }

    private var incomplete: Bool {
        store.projectDetailsIncomplete || store.currentPeriod.totalTokens == nil
    }
}

private struct ProjectEntry: Identifiable {
    let id: String
    let usage: ProjectUsage

    static func ranked(_ projects: [String: ProjectUsage]) -> [Self] {
        projects.map { Self(id: $0.key, usage: $0.value) }
            .sorted { ($1.usage.tokens, $0.id) < ($0.usage.tokens, $1.id) }
    }

    var tools: String {
        BreakdownEntry.ranked(usage.clients)
            .map { ClientPresentation.displayName(for: $0.id) }.joined(separator: " · ")
    }
}

/// How one project's tokens split by tool and model.
struct ProjectDetailView: View {
    @Environment(TokenMonitorStore.self) private var store
    let projectKey: String
    var period: UsagePeriodKey?

    var body: some View {
        if let project = store.displayPeriod(period ?? store.selectedPeriod).projects?[projectKey] {
            PageList {
                Section {
                    LabeledContent("Total tokens", value: MetricFormatter.exactTokens(project.tokens)).monospacedDigit()
                }
                distribution(.tool, values: project.clients, total: project.tokens)
                distribution(.model, values: project.models ?? [:], total: project.tokens)
            }
            .navigationTitle(project.label)
            .navigationBarTitleDisplayMode(.inline)
        } else {
            ContentUnavailableView("No project data", systemImage: "folder")
        }
    }

    private func distribution(_ kind: BreakdownKind, values: [String: Double], total: Double) -> some View {
        let entries = BreakdownEntry.ranked(values)
        let maximum = UsageRowPresentation.maximum(entries.map(\.value))
        let unknown = max(0, total - values.values.reduce(0, +))
        return Section(kind.title) {
            ForEach(entries) { BreakdownRow(kind: kind, entry: $0, total: total, maximum: maximum) }
            if unknown > 0 { LabeledContent("Unknown", value: MetricFormatter.exactTokens(unknown)).monospacedDigit() }
        }
    }
}
