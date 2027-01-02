import SwiftUI

struct ProjectsView: View {
    let metric: UsageMetric
    @Environment(AppPreferences.self) private var preferences
    @Environment(TokenMonitorStore.self) private var store

    var body: some View {
        @Bindable var store = store
        let period = store.currentPeriod
        let projects = AttributionGroup.projects.readings(in: period, metric: metric, period: store.selectedPeriod,
                                                         devices: [], preview: false)
        let maximum = UsageRowPresentation.maximum(projects.map { $0.amounts.value(metric) })
        PageList {
            Section {
                ForEach(projects) { project in
                    NavigationLink(value: AppRoute.project(project.id)) {
                        let labels = project.amounts.labels(for: metric, currency: preferences.currency)
                        UsageRow(
                            title: project.name ?? project.id,
                            value: labels.primary,
                            valueDetail: labels.detail,
                            meter: .init(value: project.amounts.value(metric), maximum: maximum, color: DesignTokens.usage)
                        ) {
                            Image(systemName: "folder").foregroundStyle(.secondary)
                        } detail: {
                            let clients = period.projects?[project.id]?.clients ?? [:]
                            Text(verbatim: BreakdownEntry.ranked(clients)
                                .map { ClientPresentation.displayName(for: $0.id) }.joined(separator: " · "))
                        } status: {
                            EmptyView()
                        }
                    }
                }
            } header: {
                PeriodSectionHeader(store: store, metric: metric, currency: preferences.currency)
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
