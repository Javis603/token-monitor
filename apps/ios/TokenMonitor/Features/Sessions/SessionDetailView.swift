import SwiftUI

/// Everything one session row leaves out. Looks its entry up by id, so an open
/// page keeps following the live reading.
struct SessionDetailView: View {
    @Environment(AppPreferences.self) private var preferences
    @Environment(TokenMonitorStore.self) private var store
    @Environment(\.locale) private var locale
    let entryID: String
    var period: UsagePeriodKey?

    var body: some View {
        SessionTimeline(period: period ?? store.sessionsPeriod, selection: entryID) { [entryID] source, now in
            source.entry(id: entryID, now: now)
        } content: { entry, now in
            if let entry {
                page(entry, now: now)
            } else {
                ContentUnavailableView("Session details unavailable", systemImage: "bubble.left.and.bubble.right",
                                       description: Text("This session is not in the selected period."))
            }
        }
        .navigationTitle("Session")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func page(_ entry: SessionListEntry, now: Date) -> some View {
        PageList {
            Section {} header: {
                header(entry, now: now)
            }
            if let session = entry.session {
                usage(of: SessionMetrics(entry))
                context(of: session, now: now)
            }
            models(of: entry)
            members(of: entry, now: now)
            if let session = entry.session { about(session, lastActivity: entry.lastActivity) }
        }
        .refreshable { await store.refresh() }
    }

    /// What ran and what it used, on the canvas like the Overview's headline.
    private func header(_ entry: SessionListEntry, now: Date) -> some View {
        let title = entry.title(locale: locale), identity = entry.identity(locale: locale)
        return VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 6) {
                Text(title)
                    .font(.title2.weight(.semibold))
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 6) {
                    ProviderMark(provider: entry.client, size: 16, isClient: true)
                    if title != identity { Text(identity) }
                    Spacer(minLength: 8)
                    SessionStatusLabel(state: entry.activityState(at: now))
                }
                .font(.subheadline)
                .foregroundStyle(.secondary)
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(entry.tokens.map(MetricFormatter.exactTokens) ?? "—")
                    .font(.largeTitle.weight(.semibold))
                    .lineLimit(1)
                    .minimumScaleFactor(0.5)
                    .contentTransition(.numericText())
                    .accessibilityLabel("Total tokens")
                    .accessibilityValue(entry.tokens.map(MetricFormatter.exactTokens) ?? "—")
                if let cost = entry.cost {
                    Text(MetricFormatter.compactUsageCost(cost, unpricedTokens: entry.unpricedTokens, currency: preferences.currency))
                        .font(.title3)
                        .foregroundStyle(.secondary)
                        .accessibilityLabel("Total cost")
                        .accessibilityValue(MetricFormatter.compactUsageCost(cost, unpricedTokens: entry.unpricedTokens, currency: preferences.currency))
                }
            }
            .monospacedDigit()
        }
        .foregroundStyle(.primary)
        .textCase(nil)
        .listRowInsets(EdgeInsets(top: 8, leading: 4, bottom: 0, trailing: 4))
    }

    @ViewBuilder private func usage(of metrics: SessionMetrics) -> some View {
        let calls = metrics.calls > 0 ? MetricFormatter.exactTokens(Double(metrics.calls)) : nil
        if metrics.cacheHitReading != nil || metrics.outputSpeedReading != nil || calls != nil {
            Section("Usage") {
                reading("Cache hit rate", metrics.cacheHitReading)
                reading("Average speed", metrics.outputSpeedReading)
                reading("Calls", calls)
            }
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
                        UsageMeter(value: used, maximum: 100, color: SessionContextLabel.tone(used: used), height: 5)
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
                    NavigationLink(value: AppRoute.session(id: key, period: period)) {
                        SessionRow(entry: SessionListEntry(id: key, session: session, reviews: []), maximum: maximum, now: now, style: .member)
                    }
                }
            }
        }
    }

    private func about(_ session: SessionUsage, lastActivity: Date) -> some View {
        Section("Details") {
            reading("Project", session.projectLabel)
            reading("Device", session.sourceDeviceName)
            date("Started", Date.hubTimestamp(from: session.startedAt))
            date("Last activity", lastActivity == .distantPast ? nil : lastActivity)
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

    @ViewBuilder private func date(_ title: LocalizedStringKey, _ date: Date?) -> some View {
        if let date {
            LabeledContent(title) { Text(date, format: .dateTime.month().day().hour().minute()) }
        }
    }
}
