import SwiftUI

/// The first quota providers in the user's order, one row per account.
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
                TimelineView(.periodic(from: .now, by: 60)) { timeline in
                    SurfaceCard {
                        VStack(alignment: .leading, spacing: 12) {
                            ForEach(groups) { group in
                                if group.accounts.count > 1, preferences.workbuddyQuotaTotalEnabled,
                                   let first = group.accounts.first, let total = WorkBuddyQuotaTotal.window(for: group.accounts) {
                                    Text("Combined quota").font(DesignTokens.rowTitle)
                                    LimitWindowRow(provider: first, window: total, now: timeline.date)
                                    Divider()
                                }
                                ForEach(group.accounts) { account in
                                    LimitSummaryRow(provider: account, namesAccount: group.accounts.count > 1, now: timeline.date)
                                    if account.id != group.accounts.last?.id { Divider() }
                                }
                                if group.id != groups.last?.id { Divider() }
                            }
                        }
                    }
                }
            }
        }
    }
}
