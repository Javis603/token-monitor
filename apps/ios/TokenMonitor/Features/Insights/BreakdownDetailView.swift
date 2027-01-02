import SwiftUI

struct BreakdownDetailView: View {
    @Environment(AppPreferences.self) private var preferences
    @Environment(TokenMonitorStore.self) private var store
    @State private var query = ""
    let kind: BreakdownKind
    let metric: UsageMetric

    var body: some View {
        @Bindable var store = store
        let period = store.currentPeriod
        let group: AttributionGroup = kind == .tool ? .tools : .models
        let all = group.readings(in: period, metric: metric, period: store.selectedPeriod, devices: [], preview: false)
        let total = metric == .cost && (period.unpricedTokens ?? 0) > 0 ? nil : period.amounts.value(metric)
        let entries = query.isEmpty ? all : all.filter { kind.displayName(for: $0.id).localizedStandardContains(query) }
        let maximum = UsageRowPresentation.maximum(all.map { $0.amounts.value(metric) })
        PageList {
            Section {
                ForEach(entries) { row in
                    BreakdownRow(kind: kind, id: row.id, amounts: row.amounts, total: total, maximum: maximum, metric: metric)
                }
            } header: {
                PeriodSectionHeader(store: store, metric: metric, currency: preferences.currency)
            }
            if kind == .model, query.isEmpty {
                Section {
                    if let speed = period.averageOutputTokensPerSecond {
                        LabeledContent("Average speed", value: speed.formatted(.number.precision(.fractionLength(0...1))) + " tok/s")
                            .font(.subheadline)
                            .monospacedDigit()
                            .accessibilityHint("Average output speed for requests with reported timing in the selected period.")
                    }
                    ModelLiveRatesView()
                }
            }
        }
        .overlay {
            if !query.isEmpty, entries.isEmpty { ContentUnavailableView.search(text: query) }
            else if all.isEmpty { ContentUnavailableView("No breakdown available", systemImage: "chart.bar.xaxis") }
        }
        .refreshable { await store.refresh() }
        .searchable(text: $query)
        .searchToolbarBehavior(.minimize)
        .periodBar(selection: $store.selectedPeriod)
        .navigationTitle(Text(kind.title))
        .navigationBarTitleDisplayMode(.inline)
    }
}
