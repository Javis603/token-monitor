import SwiftUI

/// The first quota providers in the user's order, every account on one card.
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
                let shared = Set(groups.filter { $0.accounts.count > 1 }.map(\.id))
                TimelineView(.periodic(from: .now, by: 60)) { timeline in
                    CardRows(items: groups.flatMap(\.accounts)) { account in
                        LimitSummaryRow(provider: account, namesAccount: shared.contains(account.normalizedProviderID), now: timeline.date)
                    }
                }
            }
        }
    }
}
