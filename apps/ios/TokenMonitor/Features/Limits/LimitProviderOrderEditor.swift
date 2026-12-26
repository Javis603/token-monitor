import SwiftUI

/// Order/visibility editor for AI Limits. Rows are the union of providers the
/// Hub reports and ids in the saved order; the desktop catalog order is the
/// default and fills in behind it.
struct LimitProviderOrderEditor: View {
    @Environment(AppPreferences.self) private var preferences
    @Environment(TokenMonitorStore.self) private var store

    var body: some View {
        @Bindable var preferences = preferences
        PageList {
            Section {
                ForEach(rowIDs, id: \.self) { id in
                    row(for: id)
                }
                .onMove(perform: move)
            } header: {
                HStack {
                    Text("Providers")
                    Spacer()
                    Text("\(visibleCount) visible")
                }
                .textCase(nil)
            } footer: {
                Text("Touch and hold a provider to move it. Changes apply to this iPhone and its widgets.")
            }

            if rowIDs.contains("workbuddy") {
                Section {
                    Toggle("Show combined quota", isOn: $preferences.workbuddyQuotaTotalEnabled)
                } header: {
                    Text(verbatim: "WorkBuddy")
                } footer: {
                    Text("Shown only when every account has a fresh, matching finite quota. Individual accounts remain visible.")
                }
            }

            if !preferences.limitProviderOrder.isEmpty || !preferences.hiddenLimitProviders.isEmpty {
                Section {
                    if !preferences.limitProviderOrder.isEmpty {
                        Button("Reset to default order") { preferences.limitProviderOrder = [] }
                    }
                    if !preferences.hiddenLimitProviders.isEmpty {
                        Button("Show all providers") { preferences.hiddenLimitProviders = [] }
                    }
                } footer: {
                    if !preferences.limitProviderOrder.isEmpty { Text("Default order matches the desktop app.") }
                }
            }
        }
        .navigationTitle("AI Limits")
        .navigationBarTitleDisplayMode(.inline)
    }

    /// Hub-reported providers plus saved entries, in the effective order.
    private var rowIDs: [String] {
        let present = (store.stats?.limits?.providers ?? []).map {
            $0.normalizedProviderID
        }
        let ids = present
            + preferences.limitProviderOrder
            + Array(preferences.hiddenLimitProviders)
        return LimitProviderOrder.sortedIDs(ids, order: preferences.limitProviderOrder)
    }

    private var visibleCount: Int {
        rowIDs.filter { !preferences.hiddenLimitProviders.contains($0) }.count
    }

    private func row(for id: String) -> some View {
        Toggle(isOn: visibility(of: id)) {
            Label {
                Text(verbatim: ProviderPresentation.displayName(for: id))
            } icon: {
                ProviderMark(provider: id, size: UsageRowMetrics.markSize).accessibilityHidden(true)
            }
        }
    }

    private func visibility(of id: String) -> Binding<Bool> {
        Binding {
            !preferences.hiddenLimitProviders.contains(id)
        } set: { visible in
            if visible { preferences.hiddenLimitProviders.remove(id) } else { preferences.hiddenLimitProviders.insert(id) }
        }
    }

    private func move(from source: IndexSet, to destination: Int) {
        var ids = rowIDs
        ids.move(fromOffsets: source, toOffset: destination)
        preferences.limitProviderOrder = ids
    }
}

#if DEBUG
#Preview {
    NavigationStack {
        LimitProviderOrderEditor()
            .environment(TokenMonitorStore.preview)
            .environment(AppPreferences.preview)
    }
}
#endif
