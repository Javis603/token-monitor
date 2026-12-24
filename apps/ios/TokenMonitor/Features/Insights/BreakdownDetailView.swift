import SwiftUI

struct BreakdownDetailView: View {
    @Environment(TokenMonitorStore.self) private var store
    @State private var query = ""
    let kind: BreakdownKind

    var body: some View {
        @Bindable var store = store
        let period = store.currentPeriod
        let all = kind.entries(in: period)
        let entries = query.isEmpty ? all : all.filter { kind.displayName(for: $0.id).localizedStandardContains(query) }
        let maximum = UsageRowPresentation.maximum(all.map(\.value))
        PageList {
            Section {
                ForEach(entries) { BreakdownRow(kind: kind, entry: $0, total: period.totalTokens, maximum: maximum) }
            } header: {
                PeriodSectionHeader(store: store)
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
