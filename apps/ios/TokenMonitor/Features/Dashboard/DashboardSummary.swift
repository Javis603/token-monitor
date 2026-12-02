import Charts
import SwiftUI

struct DashboardHero: View {
    let snapshot: DashboardSnapshot
    @Environment(TokenMonitorStore.self) private var store
    @Environment(AppPreferences.self) private var preferences
    @Environment(\.tokenUnits) private var units
    @Environment(\.locale) private var locale

    var body: some View {
        let usage = snapshot.period
        SurfaceCard {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    Text("Total tokens").font(.subheadline.weight(.semibold)).foregroundStyle(.secondary)
                    Spacer()
                    TimelineView(.periodic(from: .now, by: 30)) { clock in
                        let today: UsagePeriod = snapshot.deviceID.map { id in
                            snapshot.devices.first { $0.id == id && $0.stale != true }?.period(.today) ?? .unknown
                        } ?? store.displayPeriod(.today)
                        let running = SessionPreviewPresentation.runningCount(today.sessions ?? [:], at: clock.date,
                            activity: today.sessionActivity,
                            grokBotIDs: SessionListEntry.grokBotIDs([UsagePeriodKey.today.rawValue: today],
                                                                   authoritative: store.stats?.grokBotSessionIds))
                        if running > 0 {
                            Label {
                                Text("\(running) running")
                            } icon: { Image(systemName: "bolt.fill") }
                            .font(.caption.weight(.semibold)).foregroundStyle(.teal)
                        }
                    }
                }
                ViewThatFits(in: .horizontal) {
                    HStack(alignment: .bottom, spacing: 18) {
                        headline
                        Spacer(minLength: 8)
                        HStack(alignment: .firstTextBaseline, spacing: 16) { activity }
                            .fixedSize(horizontal: true, vertical: false)
                    }
                    .frame(minWidth: 520)
                    VStack(alignment: .leading, spacing: 10) {
                        headline
                        ViewThatFits(in: .horizontal) {
                            HStack(alignment: .firstTextBaseline, spacing: 20) { activity }
                            VStack(alignment: .leading, spacing: 5) { activity }
                        }
                    }
                }
                if let total = usage.totalTokens, total > 0 {
                    TokenRibbon(usage: usage, total: total)
                }
                if !snapshot.devices.isEmpty && snapshot.devices.allSatisfy({ $0.stale == true }) {
                    Label("Usage data is stale", systemImage: "clock.badge.exclamationmark")
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
            .frame(maxHeight: .infinity, alignment: .topLeading)
        }
    }

    private var headline: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(snapshot.period.totalTokens.map(MetricFormatter.exactTokens) ?? "—")
                .font(.largeTitle.bold().monospacedDigit())
                .lineLimit(1).minimumScaleFactor(0.5)
                .accessibilityLabel("Total tokens")
                .accessibilityValue(snapshot.period.totalTokens.map(MetricFormatter.exactTokens) ?? String(localized: "No data"))
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 12) { totalAndCost }
                VStack(alignment: .leading, spacing: 4) { totalAndCost }
            }
            .font(.subheadline.weight(.semibold).monospacedDigit())
        }
    }

    @ViewBuilder private var totalAndCost: some View {
        if let total = snapshot.period.totalTokens, total >= 1000 {
            Text(verbatim: "≈ " + MetricFormatter.tokens(total, units: units, locale: locale))
                .foregroundStyle(.secondary)
        }
        let cost = snapshot.period.costUsd.map {
            MetricFormatter.historyCostFromUSD($0, unpricedTokens: snapshot.period.unpricedTokens, currency: preferences.currency)
        }
        Text(verbatim: cost ?? "—")
            .accessibilityLabel("Total cost").accessibilityValue(cost ?? String(localized: "No data"))
    }

    @ViewBuilder private var activity: some View {
        metric("Active time", value: snapshot.activeTimeMs.map {
            MetricFormatter.duration(milliseconds: $0, locale: locale)
        })
        metric("Messages", value: snapshot.messages.map(MetricFormatter.exactTokens))
    }

    private func metric(_ title: LocalizedStringKey, value: String?) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title).foregroundStyle(.secondary)
            Text(verbatim: value ?? "—").fontWeight(.semibold).monospacedDigit()
        }
        .font(.caption).fixedSize(horizontal: true, vertical: false).accessibilityElement(children: .combine)
    }
}

private struct TokenRibbon: View {
    let usage: UsagePeriod
    let total: Double
    @Environment(\.tokenUnits) private var units
    @Environment(\.locale) private var locale

    private struct Portion: Identifiable {
        let id: String
        let color: Color
        let value: Double
    }

    private var portions: [Portion] {
        let read = usage.cacheReadTokens ?? 0
        let written = usage.cacheWriteTokens ?? 0
        let output = usage.outputTokens ?? 0
        let remainder = max(0, total - read - written - output)
        // A missing component is not proof that the remaining tokens were ordinary input.
        let canInferInput = usage.cacheReadTokens != nil && usage.cacheWriteTokens != nil
            && usage.outputTokens != nil
            && (usage.capabilities?.tokenComponents != false || usage.unclassifiedTokens != nil)
        let unknown = canInferInput ? min(remainder, usage.unclassifiedTokens ?? 0) : remainder
        return [
            Portion(id: "Cache read", color: .teal, value: read),
            Portion(id: "Input cache miss", color: .blue, value: written + remainder - unknown),
            Portion(id: "Output", color: .orange, value: output),
            Portion(id: "Unclassified", color: .gray, value: unknown)
        ].filter { $0.value > 0 }
    }

    var body: some View {
        let parts = portions
        let tools = usage.clientEntries.filter { $0.value > 0 }.prefix(8)
        let toolTokens = tools.reduce(0) { $0 + $1.value }
        if !parts.isEmpty || toolTokens > 0 {
            if toolTokens > 0 {
                GeometryReader { geometry in
                    HStack(spacing: 0) {
                        ForEach(tools) { tool in
                            ClientPresentation.color(for: tool.id)
                                .frame(width: geometry.size.width * (tool.value / toolTokens))
                        }
                    }
                    .clipShape(.capsule)
                }
                .frame(height: 8)
                .accessibilityLabel("Tools").accessibilityValue(tools.map { entry in
                    ClientPresentation.displayName(for: entry.id) + " " + MetricFormatter.exactTokens(entry.value)
                }.joined(separator: ", "))
            }
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: 14) {
                    legend(parts)
                    Spacer(minLength: 0)
                    cacheHit
                }
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 118), alignment: .leading)],
                          alignment: .leading, spacing: 8) {
                    legend(parts)
                    cacheHit
                }
            }
            .font(.caption)
        }
    }

    @ViewBuilder private func legend(_ parts: [Portion]) -> some View {
        ForEach(parts) { part in
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                Circle().fill(part.color).frame(width: 6, height: 6)
                    .accessibilityHidden(true)
                Text(LocalizedStringKey(part.id)).foregroundStyle(.secondary)
                Text(MetricFormatter.tokens(part.value, units: units, locale: locale))
                    .fontWeight(.semibold).monospacedDigit()
                    .accessibilityLabel(MetricFormatter.exactTokens(part.value))
            }
            .accessibilityElement(children: .combine)
        }
    }

    @ViewBuilder private var cacheHit: some View {
        if let hit = usage.cacheHitPercent {
            HStack(spacing: 4) {
                Text("Cache hit").foregroundStyle(.secondary)
                Text(MetricFormatter.percent(hit)).fontWeight(.semibold)
            }
            .accessibilityElement(children: .combine)
        }
    }
}

struct DashboardVelocity: View {
    let snapshot: DashboardSnapshot
    @Environment(TokenMonitorStore.self) private var store
    @Environment(\.locale) private var locale
    @Environment(\.tokenUnits) private var units
    @State private var clockStart = Date.now
    @State private var history: [SpeedSample] = []
    @State private var showsBurn = false
    @State private var showsAllModels = false

    private struct SpeedSample: Identifiable {
        let id: Date
        let output: Double
        let burn: Double?
        let series: Date
    }

    var body: some View {
        TimelineView(.periodic(from: clockStart, by: 2)) { timeline in
            let now = timeline.date
            let reading = store.liveOutputRate(at: now)?.scoped(to: snapshot.deviceID)
            SurfaceCard {
                VStack(alignment: .leading, spacing: 10) {
                    HStack(alignment: .firstTextBaseline) {
                        Text("Live velocity").font(.headline)
                        Spacer()
                        let status: LocalizedStringKey = reading.map { $0.isIdle ? "Idle" : "Live" } ?? "Waiting for samples"
                        Text(status)
                            .font(.caption.weight(.medium)).foregroundStyle(reading?.isIdle == false ? Color.teal : .secondary)
                    }
                    Button { showsBurn.toggle() } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            HStack(alignment: .firstTextBaseline, spacing: 4) {
                                Text(verbatim: rate(showsBurn ? reading?.tokensPerMinute : reading?.tokensPerSecond))
                                    .font(.title.bold().monospacedDigit())
                                Text(verbatim: showsBurn ? "TPM" : "tok/s").font(.subheadline)
                                Image(systemName: "arrow.left.arrow.right").font(.caption2)
                            }
                            Text(verbatim: rate(showsBurn ? reading?.tokensPerSecond : reading?.tokensPerMinute)
                                 + (showsBurn ? " tok/s" : " TPM"))
                                .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                        }
                        .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .accessibilityHint("Switch between output speed and total tokens per minute.")
                    if history.count > 1 {
                        Chart(history) { sample in
                            if let value = showsBurn ? sample.burn : sample.output {
                                LineMark(x: .value("Time", sample.id), y: .value(showsBurn ? "TPM" : "tok/s", value),
                                         series: .value("Interval", sample.series))
                                    .foregroundStyle(.teal)
                            }
                        }
                        .chartXScale(domain: now.addingTimeInterval(-300)...now)
                        .chartXAxis(.hidden).chartYAxis(.hidden)
                        .frame(height: 40)
                        .accessibilityLabel("Recent token rate")
                    }
                    let models = modelRates(reading)
                    if !models.isEmpty {
                        Divider()
                        ForEach(models.prefix(showsAllModels ? models.count : 3), id: \.key) { item in
                            LabeledContent {
                                Text(verbatim: rate(item.value) + (showsBurn ? " TPM" : " tok/s"))
                                    .monospacedDigit()
                            } label: {
                                Text(verbatim: item.key)
                            }
                            .font(.caption)
                        }
                        if models.count > 3 {
                            Button(showsAllModels ? "Show less" : "Show all") { showsAllModels.toggle() }
                                .font(.subheadline).frame(minHeight: 44)
                        }
                    } else {
                        Text(String(localized: "No live model timing available", table: "AppAlignment"))
                            .font(.caption).foregroundStyle(.secondary)
                    }
                }
                .frame(maxHeight: .infinity, alignment: .topLeading)
            }
            .onChange(of: timeline.date, initial: true) { _, date in
                history.removeAll { date.timeIntervalSince($0.id) > 300 }
                guard let reading, !reading.isIdle else { return }
                let last = history.last
                let series = last.flatMap { date.timeIntervalSince($0.id) < 4 ? $0.series : nil } ?? date
                history.append(SpeedSample(id: date, output: reading.tokensPerSecond, burn: reading.tokensPerMinute, series: series))
            }
        }
        .onChange(of: snapshot.deviceID) { history = []; showsAllModels = false }
    }

    private func modelRates(_ reading: LiveTokenRateTracker.Reading?) -> [(key: String, value: Double)] {
        (reading?.devices ?? []).flatMap(\.models).reduce(into: [String: Double]()) { values, model in
            values[model.id, default: 0] += showsBurn ? model.tokensPerMinute : model.tokensPerSecond
        }.sorted { $0.value == $1.value ? $0.key < $1.key : $0.value > $1.value }
    }

    private func rate(_ value: Double?) -> String {
        guard let value else { return "—" }
        if value > 0 && value < 0.1 { return "<0.1" }
        return value >= 10_000 ? MetricFormatter.tokens(value, units: units, locale: locale)
            : value.formatted(.number.precision(.fractionLength(0...1)))
    }
}

struct DashboardAttribution: View {
    let snapshot: DashboardSnapshot
    @Environment(AppPreferences.self) private var preferences
    @Environment(\.dynamicTypeSize) private var dynamicType
    @State private var kind: BreakdownKind?
    @State private var expanded = false

    var body: some View {
        let usage = snapshot.period
        SurfaceCard {
            VStack(alignment: .leading, spacing: 14) {
                Text("Attribution").font(.headline)
                if dynamicType.isAccessibilitySize {
                    filters.pickerStyle(.menu)
                } else {
                    filters.pickerStyle(.segmented)
                }
                if kind != .model { ranking(.tool, entries: usage.clientEntries) }
                if kind == nil { Divider() }
                if kind != .tool { ranking(.model, entries: usage.modelEntries) }
                if (kind != .model && usage.clientEntries.count > preferences.homeCount("tool"))
                    || (kind != .tool && usage.modelEntries.count > preferences.homeCount("model")) {
                    Button(expanded ? "Show less" : "Show all") { expanded.toggle() }
                        .font(.subheadline).frame(minHeight: 44)
                }
            }
        }
        .onChange(of: kind) { expanded = false }
        .onChange(of: snapshot.selection) { expanded = false }
    }

    private var filters: some View {
        Picker("Attribution", selection: $kind) {
            Text("All").tag(nil as BreakdownKind?)
            Text("Tools").tag(Optional(BreakdownKind.tool))
            Text("Models").tag(Optional(BreakdownKind.model))
        }
    }

    @ViewBuilder private func ranking(_ section: BreakdownKind, entries: [BreakdownEntry]) -> some View {
        if kind == nil { Text(LocalizedStringKey(section.title)).font(.caption.weight(.semibold)).foregroundStyle(.secondary) }
        BreakdownCard(kind: section, entries: entries, total: snapshot.period.totalTokens ?? 0,
                      limit: expanded ? entries.count : preferences.homeCount(section == .tool ? "tool" : "model"))
    }
}

struct DashboardWork: View {
    let snapshot: DashboardSnapshot
    @Environment(AppPreferences.self) private var preferences
    @State private var mode = Mode.sessions
    @State private var expanded = false

    private enum Mode: String, CaseIterable {
        case sessions = "Sessions", running = "Running", workspaces = "Workspaces", devices = "Devices"
    }

    var body: some View {
        let usage = snapshot.period
        SurfaceCard {
            VStack(alignment: .leading, spacing: 14) {
                Picker("Activity", selection: $mode) {
                    ForEach(Mode.allCases, id: \.self) { mode in
                        Text(LocalizedStringKey(mode.rawValue)).tag(mode)
                    }
                }
                .pickerStyle(.menu).font(.headline)
                .accessibilityLabel("Activity")
                switch mode {
                case .devices:
                    let devices = snapshot.devices
                    let limit = preferences.homeCount("device")
                    if devices.isEmpty {
                        Text("No devices reported").foregroundStyle(.secondary)
                    }
                    let maximum = UsageRowPresentation.maximum(devices.map { $0.periods?[snapshot.selection.rawValue]?.totalTokens })
                    ForEach(devices.prefix(expanded ? devices.count : limit)) { device in
                        if let native = snapshot.selection.native {
                            DeviceRow(device: device, period: native, barMaximum: maximum, showsDetails: true)
                        } else {
                            let value = device.periods?[snapshot.selection.rawValue]?.totalTokens
                            LabeledContent(device.displayName, value: value.map(MetricFormatter.exactTokens) ?? "—")
                            UsageMeter(value: value, maximum: maximum, color: DesignTokens.accent)
                        }
                    }
                    showAll(count: devices.count, limit: limit)
                case .workspaces:
                    workspaceList(usage)
                case .sessions, .running:
                    sessionList(usage)
                }
                if mode != .devices, let omitted = usage.sessionDetailsOmitted, omitted > 0 {
                    Text("Some session details were omitted by the sending device. Usage totals still include them.")
                        .font(.footnote).foregroundStyle(.secondary)
                }
            }
        }
        .onChange(of: mode) { expanded = false }
        .onChange(of: snapshot.selection) { expanded = false }
    }

    @ViewBuilder private func sessionList(_ usage: UsagePeriod) -> some View {
        // Compute the grouped rows only on the session activity clock, not the velocity clock.
        TimelineView(.periodic(from: .now, by: 30)) { timeline in
            let all = SessionListEntry.rows(usage.sessions ?? [:], activity: usage.sessionActivity,
                grokBotIDs: SessionListEntry.grokBotIDs([snapshot.selection.rawValue: usage]),
                now: timeline.date)
            let rows = mode == .running ? all.filter {
                let state = $0.activityState(at: timeline.date)
                return state == .running || state == .waiting
            } : all
            let limit = preferences.homeCount("session")
            let maximum = UsageRowPresentation.maximum(rows.map(\.tokens))
            VStack(alignment: .leading, spacing: 14) {
                if rows.isEmpty {
                    let missing = usage.sessions == nil && usage.totalTokens != 0
                    let label: LocalizedStringKey = missing ? "Session details unavailable for this period" :
                        (mode == .running ? "No running sessions" : "No sessions in this period")
                    Text(label).font(.subheadline).foregroundStyle(.secondary)
                }
                ForEach(rows.prefix(expanded ? rows.count : limit)) { item in
                    if item.isSessionGroup {
                        SessionGroupRow(entry: item, maximum: maximum, now: timeline.date)
                    } else if let session = item.session {
                        SessionRow(session: session, sessionKey: item.id, maximum: maximum, now: timeline.date)
                    } else {
                        BackgroundReviewGroupRow(entry: item, maximum: maximum, now: timeline.date)
                    }
                }
                showAll(count: rows.count, limit: limit)
            }
        }
    }

    private struct Workspace: Identifiable {
        let id: String
        let name: String
        let tokens: Double?
    }

    @ViewBuilder private func workspaceList(_ usage: UsagePeriod) -> some View {
        let projects = workspaces(usage)
        let limit = preferences.homeCount("session")
        if projects.isEmpty {
            Text("No workspaces reported").font(.subheadline).foregroundStyle(.secondary)
        } else {
            let maximum = UsageRowPresentation.maximum(projects.map(\.tokens))
            ForEach(projects.prefix(expanded ? projects.count : limit)) { project in
                VStack(alignment: .leading, spacing: 5) {
                    LabeledContent {
                        Text(verbatim: project.tokens.map(MetricFormatter.exactTokens) ?? "—")
                            .monospacedDigit()
                    } label: {
                        Label(project.name, systemImage: "folder")
                    }
                    UsageMeter(value: project.tokens, maximum: maximum, color: DesignTokens.accent)
                }
                .font(.subheadline).accessibilityElement(children: .combine)
            }
            showAll(count: projects.count, limit: limit)
        }
    }

    private func workspaces(_ usage: UsagePeriod) -> [Workspace] {
        // The Hub's project totals can survive bounded or absent session summaries.
        let facts: [(name: String, tokens: Double?)]
        if let rollup = usage.projects, !rollup.isEmpty {
            facts = rollup.map { ($0.value.label ?? $0.key, $0.value.tokens) }
        } else {
            facts = (usage.sessions ?? [:]).values.compactMap { session in
                session.projectLabel.map { ($0, session.measuredTokens) }
            }
        }
        let groups = Dictionary(grouping: facts) { $0.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
        return groups.compactMap { id, members in
            guard !id.isEmpty, let name = members.map(\.name).min() else { return nil }
            let values = members.compactMap(\.tokens)
            return Workspace(id: id, name: name, tokens: values.count == members.count ? values.reduce(0, +) : nil)
        }.sorted {
            ($0.tokens ?? -1) == ($1.tokens ?? -1) ? $0.id < $1.id : ($0.tokens ?? -1) > ($1.tokens ?? -1)
        }
    }

    @ViewBuilder private func showAll(count: Int, limit: Int) -> some View {
        if count > limit {
            Button(expanded ? "Show less" : "Show all") { expanded.toggle() }
                .font(.subheadline).frame(minHeight: 44)
        }
    }
}
