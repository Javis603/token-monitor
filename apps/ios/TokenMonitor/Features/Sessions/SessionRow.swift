import SwiftUI

/// One entry of a session list: a session, a conversation group, or a fixed
/// aggregate such as background reviews. Everything else lives a tap away in
/// `SessionDetailView`. `compact` is the Overview's two-line form.
struct SessionRow: View {
    enum Style { case list, overview, member }

    @Environment(\.locale) private var locale
    @Environment(AppPreferences.self) private var preferences
    let entry: SessionListEntry
    var maximum: Double = 0
    let now: Date
    var style: Style = .list

    private var compact: Bool { style == .overview }

    var body: some View {
        let state = entry.activityState(at: now)
        let asset = ClientPresentation.assetName(for: entry.client)
        let project = style == .member ? nil : entry.listProject
        let named = entry.session?.displayTitle != nil || project != nil
        let tokens = entry.tokens
        UsageRow(
            title: project ?? entry.title(locale: locale),
            value: tokens.map { compact ? MetricFormatter.tokens($0) : MetricFormatter.exactTokens($0) } ?? "—",
            valueDetail: compact || tokens == nil ? nil : entry.cost.map {
                MetricFormatter.compactUsageCost($0, unpricedTokens: entry.unpricedTokens, currency: preferences.currency)
            },
            meter: compact ? nil : .init(value: tokens, maximum: maximum, color: ClientPresentation.color(for: entry.client)),
            markLabel: markLabel(state: state, named: named)
        ) {
            BrandMark(asset: asset)
                .overlay(alignment: .bottomTrailing) {
                    if state == .running || state == .waiting {
                        Image(systemName: state == .running ? "circle.fill" : "pause.circle.fill")
                            .font(.system(size: state == .running ? 8 : 11, weight: .bold))
                            .foregroundStyle(state == .running ? DesignTokens.running : DesignTokens.warning)
                            .padding(1.5)
                            .background(DesignTokens.surface, in: Circle())
                            .offset(x: 3, y: 3)
                    }
                }
        } detail: {
            if let group = entry.group {
                Text(group == .grokBot ? "\(entry.reviews.count) activity records" : "\(entry.reviews.count) background runs")
            } else if let session = entry.session {
                let identity = named ? entry.identity(locale: locale, includeClient: asset == ProviderPresentation.fallbackAssetName) : ""
                let subtitle = [compact ? session.sourceDeviceName : nil, identity, compact ? entry.activityTime(now: now) : nil]
                    .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
                if !subtitle.isEmpty || entry.subagentCount > 0 {
                    HStack(spacing: 4) {
                        if !subtitle.isEmpty { Text(verbatim: subtitle) }
                        if entry.subagentCount > 0 {
                            if !subtitle.isEmpty { Text(verbatim: "·") }
                            Text("\(entry.subagentCount) subagents").layoutPriority(1)
                        }
                    }
                }
            }
        } status: {
            if compact, let session = entry.session { context(session) }
        } footer: {
            if !compact, let session = entry.session {
                VStack(alignment: .leading, spacing: 3) {
                    let activity = entry.activitySummary(now: now, locale: locale)
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 6) {
                            Text(verbatim: activity).fixedSize()
                            Spacer(minLength: 0)
                            context(session).fixedSize()
                        }
                        VStack(alignment: .leading, spacing: 3) {
                            if !activity.isEmpty { Text(verbatim: activity) }
                            context(session)
                        }
                    }
                    if let device = session.sourceDeviceName {
                        HStack(spacing: 4) {
                            Image(systemName: "display").font(.caption2).accessibilityHidden(true)
                            Text(verbatim: device).lineLimit(1)
                        }
                    }
                    if style == .list, !entry.isSessionGroup, session.displayTitle == nil, let id = session.sessionId {
                        Text(verbatim: id).lineLimit(1).truncationMode(.middle)
                    }
                }
            }
        }
    }

    private func context(_ session: SessionUsage) -> some View {
        SessionContextLabel(session: session, now: now)
            .font(.caption2).monospacedDigit()
    }

    private func markLabel(state: SessionActivityState, named: Bool) -> Text? {
        let client = named ? ClientPresentation.displayName(for: entry.client) : nil
        let status: String? = switch state {
        case .running: String(localized: "Running", locale: locale)
        case .waiting: String(localized: "Waiting", locale: locale)
        case .idle, .ended: nil
        }
        let label = [client, status].compactMap { $0 }.joined(separator: ", ")
        return label.isEmpty ? nil : Text(verbatim: label)
    }
}

extension SessionListEntry {
    func title(locale: Locale) -> String {
        if let group { return String(localized: String.LocalizationValue(group.title), locale: locale) }
        return session?.displayTitle ?? identity(locale: locale)
    }
}
