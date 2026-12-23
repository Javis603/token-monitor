import SwiftUI

struct BreakdownDetailView: View {
    @Environment(TokenMonitorStore.self) private var store
    @State private var query = ""
    let kind: BreakdownKind

    var body: some View {
        @Bindable var store = store
        let entries = entries
        let maximum = UsageRowPresentation.maximum(entries.map(\.value))
        ZStack {
            AppBackground()
            ScrollView {
                VStack(alignment: .leading, spacing: DesignTokens.sectionSpacing) {
                    PeriodPicker(selection: $store.selectedPeriod)
                    if kind == .model {
                        TextField("Search models", text: $query)
                            .textFieldStyle(.roundedBorder).autocorrectionDisabled()
                            .textInputAutocapitalization(.never)
                        SurfaceCard { ModelLiveRatesView() }
                    }
                    if entries.isEmpty {
                        ContentUnavailableView(query.isEmpty ? "No breakdown available" : "No matching models",
                                               systemImage: query.isEmpty ? "chart.bar.xaxis" : "magnifyingglass")
                            .padding(.vertical, 56)
                    } else {
                        SurfaceCard {
                            LazyVStack(alignment: .leading, spacing: DesignTokens.rowDividerSpacing) {
                                ForEach(Array(entries.enumerated()), id: \.element.id) { index, entry in
                                    if index > 0 { Divider() }
                                    BreakdownItem(kind: kind, entry: entry,
                                                  total: store.currentPeriod.totalTokens,
                                                  barMaximum: maximum, showsCost: true)
                                }
                            }
                        }
                    }
                }
                .padding(.horizontal, DesignTokens.screenPadding)
                .padding(.top, 8)
                .padding(.bottom, DesignTokens.sectionSpacing)
            }
            .refreshable { await store.refresh() }
        }
        .navigationTitle(Text(LocalizedStringKey(kind.title)))
        .navigationBarTitleDisplayMode(.inline)
        .toolbarVisibility(.visible, for: .navigationBar)
    }

    private var entries: [BreakdownEntry] {
        switch kind {
        case .tool: store.currentPeriod.clientEntries
        case .model: store.currentPeriod.modelEntries.filter { query.isEmpty || $0.id.localizedStandardContains(query) }
        }
    }

}
