import SwiftUI

/// The first quota providers in the user's order, read as on the Limits tab.
struct LimitPreviewSection: View {
    @Environment(AppPreferences.self) private var preferences
    @Environment(TokenMonitorStore.self) private var store
    let showAll: () -> Void

    var body: some View {
        PageSection("AI Limits", action: showAll) {
            let groups = LimitProviderGroup.grouped(
                store.stats?.orderedLimits(order: preferences.limitProviderOrder, hidden: preferences.hiddenLimitProviders) ?? []
            ).prefix(preferences.homeLimitCount)
            if groups.isEmpty {
                CardPlaceholder(title: "No visible limits", systemImage: "gauge.open.with.lines.needle.33percent")
            } else {
                SurfaceCard {
                    VStack(alignment: .leading, spacing: 14) {
                        ForEach(groups) { group in
                            ProviderLimitCard(providers: group.accounts)
                            if group.id != groups.last?.id { Divider() }
                        }
                    }
                }
            }
        }
    }
}
