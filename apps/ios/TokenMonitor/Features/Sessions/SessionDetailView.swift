import SwiftUI

/// Everything one session row leaves out. Looks its entry up by id, so an open
/// page keeps following the live reading.
struct SessionDetailView: View {
    @Environment(AppPreferences.self) private var preferences
    @Environment(TokenMonitorStore.self) private var store
    @Environment(\.locale) private var locale
    let entryID: String

    var body: some View {
        TimelineView(.periodic(from: .now, by: 30)) { timeline in
            if let entry = store.sessionEntry(id: entryID, now: timeline.date) {
                page(entry, now: timeline.date)
            } else {
                ContentUnavailableView("Session details unavailable", systemImage: "bubble.left.and.bubble.right",
                                       description: Text("This session is not in the selected period."))
            }
        }
        .navigationTitle("Session")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func page(_ entry: SessionListEntry, now: Date) -> some View {
        List {
            Section {
                header(entry, now: now)
            }
            if let session = entry.session {
                if entry.isSessionGroup { groupUsage(entry) } else { usage(of: session) }
                context(of: session, now: now)
            } else {
                groupUsage(entry)
            }
            models(of: entry)
            members(of: entry, now: now)
            if let session = entry.session { about(session) }
        }
        .refreshable { await store.refresh() }
    }

    private func header(_ entry: SessionListEntry, now: Date) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Label {
                Text(entry.identity(locale: locale))
            } icon: {
                ProviderMark(provider: entry.client, size: 16, isClient: true)
            }
            .font(.footnote)
            .foregroundStyle(.secondary)
            if entry.title(locale: locale) != entry.identity(locale: locale) {
                Text(entry.title(locale: locale))
                    .font(.headline)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }
            SessionStatusLabel(state: entry.activityState(at: now), session: nil, now: now)
                .font(.footnote)
        }
        .padding(.vertical, 4)
    }

    private func usage(of session: SessionUsage) -> some View {
        Section("Usage") {
            reading("Total tokens", session.measuredTokens.map(MetricFormatter.exactTokens) ?? "—")
            reading("Total cost", session.costUsd.map {
                MetricFormatter.compactUsageCost($0, unpricedTokens: session.unpricedTokens ?? 0, currency: preferences.currency)
            })
            reading("Cache hit rate", session.cacheHitReading)
            reading("Average speed", session.outputSpeedReading)
            reading("Calls", session.messageCount.flatMap { $0 > 0 ? MetricFormatter.exactTokens(Double($0)) : nil })
        }
    }

    private func groupUsage(_ entry: SessionListEntry) -> some View {
        Section("Usage") {
            reading("Total tokens", entry.tokens.map(MetricFormatter.exactTokens) ?? "—")
            reading("Total cost", entry.cost.map {
                MetricFormatter.compactUsageCost($0, unpricedTokens: entry.unpricedTokens, currency: preferences.currency)
            })
        }
    }

    @ViewBuilder private func context(of session: SessionUsage, now: Date) -> some View {
        let used = session.contextUsedPercent(at: now)
        let minutes = session.cacheMinutesRemaining(at: now)
        if used != nil || minutes != nil {
            Section {
                if let used {
                    VStack(alignment: .leading, spacing: 8) {
                        LabeledContent("Context used", value: MetricFormatter.percent(used))
                        UsageMeter(value: used, maximum: 100, color: SessionStatusLabel.tone(used: used), height: 5)
                    }
                    if let tokens = session.contextTokens, let window = session.contextWindow, tokens > 0, window > 0 {
                        reading("Context window", "\(MetricFormatter.exactTokens(tokens)) / \(MetricFormatter.exactTokens(window))")
                    }
                }
                if let minutes { reading("Prompt cache", "\(minutes)m") }
            } header: {
                Text("Context")
            } footer: {
                if minutes != nil { Text("Estimated from the latest cached request.") }
            }
            .monospacedDigit()
        }
    }

    @ViewBuilder private func models(of entry: SessionListEntry) -> some View {
        let models = entry.modelEntries
        if !models.isEmpty {
            let total = max(entry.tokens ?? 0, models.reduce(0) { $0 + $1.value })
            let maximum = UsageRowPresentation.maximum(models.map(\.value))
            Section("Models") {
                ForEach(models) { BreakdownRow(kind: .model, entry: $0, total: total, maximum: maximum) }
            }
        }
    }

    @ViewBuilder private func members(of entry: SessionListEntry, now: Date) -> some View {
        let maximum = UsageRowPresentation.maximum((entry.members.map(\.session) + entry.reviews.map(\.value)).map(\.measuredTokens))
        if entry.isSessionGroup {
            let subagents = entry.members.filter { !$0.isMain }
            sessions("Main session", entry.members.filter(\.isMain).map { ($0.key, $0.session) }, maximum: maximum, now: now)
            sessions("Subagents · \(entry.subagentCount)", subagents.map { ($0.key, $0.session) }, maximum: maximum, now: now)
        }
        sessions("Runs", entry.reviews.map { ($0.key, $0.value) }, maximum: maximum, now: now)
    }

    @ViewBuilder private func sessions(_ title: LocalizedStringKey, _ sessions: [(String, SessionUsage)], maximum: Double, now: Date) -> some View {
        if !sessions.isEmpty {
            Section(title) {
                ForEach(sessions, id: \.0) { key, session in
                    NavigationLink(value: AppRoute.session(id: key)) {
                        SessionRow(entry: SessionListEntry(id: key, session: session, reviews: []), maximum: maximum, now: now)
                    }
                    .navigationLinkIndicatorVisibility(.hidden)
                }
            }
        }
    }

    private func about(_ session: SessionUsage) -> some View {
        Section("Details") {
            reading("Project", session.projectLabel)
            reading("Device", session.sourceDeviceName)
            date("Started", session.startedAt)
            date("Last activity", session.lastUsedAt)
            if let id = session.sessionId {
                LabeledContent("Session ID") {
                    Text(verbatim: id).font(.footnote.monospaced()).lineLimit(1).truncationMode(.middle).textSelection(.enabled)
                }
            }
        }
    }

    @ViewBuilder private func reading(_ title: LocalizedStringKey, _ value: String?) -> some View {
        if let value, !value.isEmpty { LabeledContent(title, value: value).monospacedDigit() }
    }

    @ViewBuilder private func date(_ title: LocalizedStringKey, _ raw: String?) -> some View {
        if let date = Date.hubTimestamp(from: raw) {
            LabeledContent(title) { Text(date, format: .dateTime.month().day().hour().minute()) }
        }
    }
}
