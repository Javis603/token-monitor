import SwiftUI

/// One entry of a session list: a session, a conversation group, or a fixed
/// aggregate such as background reviews. Everything else lives a tap away in
/// `SessionDetailView`. `compact` is the Overview's two-line form.
struct SessionRow: View {
    @Environment(\.locale) private var locale
    @Environment(AppPreferences.self) private var preferences
    let entry: SessionListEntry
    let maximum: Double
    let now: Date
    var compact = false

    private var titled: Bool { entry.group != nil || entry.session?.displayTitle != nil }

    var body: some View {
        UsageRow(
            title: entry.title(locale: locale),
            value: entry.tokens.map(MetricFormatter.exactTokens) ?? "—",
            valueDetail: entry.tokens == nil ? nil : entry.cost.map {
                MetricFormatter.compactUsageCost($0, unpricedTokens: entry.unpricedTokens, currency: preferences.currency)
            },
            meter: .init(value: entry.tokens, maximum: maximum, color: ClientPresentation.color(for: entry.client))
        ) {
            BrandMark(asset: ClientPresentation.assetName(for: entry.client))
        } detail: {
            if let group = entry.group {
                Text(group == .grokBot ? "\(entry.reviews.count) activity records" : "\(entry.reviews.count) background runs")
            } else if let session = entry.session {
                let identity = titled ? entry.identity(locale: locale) : ""
                let activity = compact ? session.activityTime(now: now) ?? "" : session.activitySummary(now: now, locale: locale)
                if compact {
                    line([identity, activity])
                } else {
                    if titled || entry.subagentCount > 0 { line([identity]) }
                    if !activity.isEmpty { Text(verbatim: activity) }
                    if let device = session.sourceDeviceName { Text(verbatim: device) }
                }
            }
        } status: {
            SessionStatusLabel(state: entry.activityState(at: now), session: entry.session, now: now)
        }
    }

    private func line(_ parts: [String]) -> Text {
        let subagents = entry.subagentCount > 0 ? String(localized: "\(entry.subagentCount) subagents", locale: locale) : ""
        return Text(verbatim: (parts + [subagents]).filter { !$0.isEmpty }.joined(separator: " · "))
    }
}

extension SessionListEntry {
    func title(locale: Locale) -> String {
        if let group { return String(localized: String.LocalizationValue(group.title), locale: locale) }
        return session?.displayTitle ?? identity(locale: locale)
    }
}
