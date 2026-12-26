import Foundation
import Observation

@MainActor
@Observable
final class TokenMonitorStore {
    var stats: HubStats?
    var history: UsageHistory?
    let subscriptions: SubscriptionStore
    var phase: ConnectionPhase = .idle {
        didSet { updateConnectionNotice() }
    }
    private(set) var connectionNoticePhase: ConnectionPhase = .live
    @ObservationIgnored var isInBackground = false {
        didSet { updateConnectionNotice() }
    }
    @ObservationIgnored private var pendingFailure: ConnectionPhase?
    @ObservationIgnored private var connectionNoticeTask: Task<Void, Never>?
    @ObservationIgnored private let connectionNoticeDelay: Duration
    @ObservationIgnored private var accountTask: Task<Void, Never>?
    @ObservationIgnored private var requestedAccountRevision: Int?
    private var accountPresentation: AccountPresentationDocument?
    private var rawLimits: LimitsSummary?

    private struct RangeReading {
        let key: RangeRequest
        let devices: [String: UsagePeriod]
        let aggregate: UsagePeriod
    }
    struct RangeRequest: Equatable {
        let period: UsagePeriodKey
        let deviceIDs: [String]
        let revisions: [String: String]
        let days: [String]
        let generation: UUID
        let historyRevision: String?
        let fallbackObservations: [String?]
        struct Omissions: Equatable {
            let sessions: Int
            let projects: Int
        }
        let omissions: [String: Omissions]
        var refresh: Int
    }
    private var fixedReadings: [UsagePeriodKey: RangeReading] = [:]
    private var rangeRefresh = 0

    func rangeRequest(_ period: UsagePeriodKey) -> RangeRequest? {
        guard let stats else { return nil }
        let needsPages = (stats.sessionDetailsOmitted?[period.rawValue] ?? 0) > 0
            || (stats.periodProjectsOmitted?[period.rawValue] ?? 0) > 0
        guard period.isFixed || ((period == .today || period == .month) && needsPages) else { return nil }
        let devices = (stats.devices ?? []).sorted { $0.id < $1.id }
        let days = devices.map { device in
            device.rangeDates(period, now: .now)?.end ?? ""
        }
        return RangeRequest(period: period, deviceIDs: devices.map(\.id), revisions: stats.fixedRangeRevisions ?? [:],
                            days: days, generation: generation, historyRevision: stats.deviceHistoryRevision ?? stats.historyRevision,
                            fallbackObservations: devices.filter { stats.fixedRangeRevisions?[$0.id] == nil }.map(\.updatedAt),
                            omissions: Dictionary(uniqueKeysWithValues: devices.compactMap { device in
                                let counts = RangeRequest.Omissions(sessions: device.sessionDetailsOmitted?[period.rawValue] ?? 0,
                                                                    projects: device.periodProjectsOmitted?[period.rawValue] ?? 0)
                                guard counts.sessions > 0 || counts.projects > 0,
                                      let current = device.rangeDates(period, now: .now)?.end,
                                      let uploaded = device.periodWindows?.today?.key,
                                      period == .month ? current.prefix(7) == uploaded.prefix(7) : current == uploaded
                                else { return nil }
                                return (device.id, counts)
                            }), refresh: rangeRefresh)
    }

    /// A refresh requests another fetch. Only a change of source, date or
    /// revision should invalidate the readings already on screen.
    private func cachedRange(_ period: UsagePeriodKey) -> RangeReading? {
        guard let reading = fixedReadings[period], var request = rangeRequest(period) else { return nil }
        request.refresh = reading.key.refresh
        return request == reading.key ? reading : nil
    }

    func loadRange(_ period: UsagePeriodKey) async {
        guard let request = rangeRequest(period), fixedReadings[period]?.key != request,
              let configuration, let devices = stats?.devices else { return }
        let now = Date.now
        var readings: [String: UsagePeriod] = [:]
        for device in devices {
            guard !Task.isCancelled else { return }
            guard period.isFixed || request.omissions[device.id] != nil else { continue }
            guard let revision = request.revisions[device.id] else { continue }
            readings[device.id] = try? await client.fetchFixedRange(period, device: device, revision: revision,
                                                                    now: now, configuration: configuration)
        }
        if let previous = cachedRange(period) {
            readings.merge(previous.devices) { fresh, _ in fresh }
        }
        if period.isFixed, readings.count < devices.count, !Task.isCancelled {
            let records = (try? await client.fetchDevices(configuration: configuration)) ?? []
            for device in devices where readings[device.id] == nil {
                if let record = records.first(where: { $0.id == device.id && $0.updatedAt == device.updatedAt }) {
                    readings[device.id] = record.historyRange(period, now: now)
                }
            }
        }
        guard !Task.isCancelled, rangeRequest(period) == request else { return }
        let aggregate = readings.count == devices.count ? UsagePeriod.aggregateFixedRange(readings) : .unknown
        fixedReadings[period] = RangeReading(key: request, devices: readings, aggregate: aggregate)
        projectModelNames()
        if !period.isFixed, let stats {
            await systemSurfaces.publish(stats: surfaceStats(stats), history: currentHistory, configuration: configuration)
        }
    }

    func usageDevices(for period: UsagePeriodKey) -> [DeviceSnapshot] {
        guard period.isFixed else { return stats?.usageDevices(for: period) ?? [] }
        let reading = cachedRange(period)
        return (stats?.devices ?? []).map { original in
            var device = original
            var periods = device.periods ?? [:]
            periods[period.rawValue] = reading?.devices[device.id]
            device.periods = periods
            return device
        }.sorted { ($0.period(period).totalTokens ?? -1) > ($1.period(period).totalTokens ?? -1) }
    }

    var selectedPeriod: UsagePeriodKey = .today
    var isRefreshing = false
    private var displayPeriods: [String: UsagePeriod] = [:]
    private var modelAliases = ModelAliasSettings()
    @ObservationIgnored private var aliasTask: Task<Void, Never>?
    @ObservationIgnored private var aliasRequestID: UUID?
    @ObservationIgnored private var aliasRevision: Int?
    @ObservationIgnored private var requestedAliasRevision: Int?
    @ObservationIgnored private var aliasesLoaded = false

    @ObservationIgnored
    private let client: any HubDataClient

    @ObservationIgnored
    private let systemSurfaces: any SystemSurfacePublishing

    @ObservationIgnored
    private var connectionTask: Task<Void, Never>?

    @ObservationIgnored
    private var configuration: HubConfiguration?

    @ObservationIgnored private var generation = UUID()
    @ObservationIgnored private var publication = 0
    @ObservationIgnored private var historyRevision: String?
    @ObservationIgnored private var refreshID: UUID?
    @ObservationIgnored private var historyTask: Task<Void, Never>?
    @ObservationIgnored private var historyRequestID: UUID?
    @ObservationIgnored private var requestedHistoryRevision: String?
    @ObservationIgnored private var liveRateTracker = LiveTokenRateTracker()

    init(
        client: any HubDataClient = HubClient(),
        systemSurfaces: any SystemSurfacePublishing = SystemSurfaceCoordinator(),
        connectionNoticeDelay: Duration = .seconds(3)
    ) {
        self.connectionNoticeDelay = connectionNoticeDelay
        self.client = client
        self.subscriptions = SubscriptionStore(client: client)
        self.systemSurfaces = systemSurfaces
    }

    deinit {
        connectionNoticeTask?.cancel()
        connectionTask?.cancel()
        historyTask?.cancel()
        aliasTask?.cancel()
    }

    /// Time suspended doesn't count toward the offline warning. Give the
    /// foreground refresh a chance to recover a dropped stream first.
    private func updateConnectionNotice() {
        switch phase {
        case .idle, .live:
            pendingFailure = nil
            connectionNoticePhase = .live
        case .connecting:
            break
        case .failed:
            if stats != nil { pendingFailure = phase }
        }
        guard !isInBackground, let failure = pendingFailure else {
            connectionNoticeTask?.cancel()
            connectionNoticeTask = nil
            return
        }
        guard connectionNoticeTask == nil, connectionNoticePhase == .live else { return }
        let delay = connectionNoticeDelay
        let generation = generation
        connectionNoticeTask = Task { [weak self] in
            do { try await Task.sleep(for: delay) } catch { return }
            guard let self, self.isCurrent(generation) else { return }
            self.connectionNoticePhase = failure
            self.connectionNoticeTask = nil
        }
    }

    private var pagedProjects: [String: (revision: String, rows: [String: ProjectUsage])] = [:]

    var projectRevisions: [String: String] {
        selectedPeriod == .allTime ? eligibleProjectRevisions : [:]
    }

    private var eligibleProjectRevisions: [String: String] {
        guard let stats else { return [:] }
        let devices = Set((stats.devices ?? []).filter {
            $0.allTimeProjectsOmitted == true && $0.allTimeProjectsIncomplete != true && $0.projectsEnabled != false
        }.map(\.id))
        return (stats.allTimeProjectRevisions ?? [:]).filter { devices.contains($0.key) }
    }

    var projectDetailsIncomplete: Bool {
        guard let stats else { return false }
        if selectedPeriod == .allTime {
            if stats.projectsIncomplete == true && (stats.devices ?? []).isEmpty { return true }
            let revisions = eligibleProjectRevisions
            return (stats.devices ?? []).contains { device in
                if device.projectsEnabled == false { return (device.period(.allTime).totalTokens ?? 0) > 0 }
                if device.allTimeProjectsIncomplete == true { return true }
                guard device.allTimeProjectsOmitted == true else { return false }
                guard let revision = revisions[device.id] else { return true }
                return pagedProjects[device.id]?.revision != revision
            }
        }
        if currentPeriod.historyOnlyDetails == true { return true }
        if let incomplete = currentPeriod.projectDetailsUnavailable { return incomplete }
        let name = selectedPeriod.rawValue
        return (stats.periodProjectsOmitted?[name] ?? 0) > 0 || (stats.sessionDetailsOmitted?[name] ?? 0) > 0
    }

    func loadProjectPages() async {
        guard let configuration else { return }
        let generation = generation
        for (device, revision) in projectRevisions where pagedProjects[device]?.revision != revision {
            guard let rows = try? await client.fetchProjectPages(device: device, revision: revision, configuration: configuration),
                  isCurrent(generation), projectRevisions[device] == revision else { continue }
            pagedProjects[device] = (revision, rows)
            projectModelNames()
        }
    }

    var currentPeriod: UsagePeriod {
        displayPeriod(selectedPeriod)
    }

    func displayPeriod(_ period: UsagePeriodKey) -> UsagePeriod {
        if period.isFixed, cachedRange(period) == nil { return .unknown }
        return displayPeriods[period.rawValue] ?? stats?.period(period) ?? .unknown
    }

    /// All-time carries no session list; today stands in for it.
    var sessionsPeriod: UsagePeriodKey { selectedPeriod == .allTime ? .today : selectedPeriod }

    func sessionEntries(in period: UsagePeriodKey, filter: SessionFilter = .init(), query: String = "", now: Date) -> [SessionListEntry] {
        let usage = displayPeriod(period)
        var sessions = usage.sessions ?? [:]
        if let client = filter.client { sessions = sessions.filter { $0.value.client == client } }
        let entries = SessionListEntry.rows(
            sessions, activity: usage.sessionActivity, query: query,
            grokBotIDs: SessionListEntry.grokBotIDs(stats?.periods ?? [:], authoritative: stats?.grokBotSessionIds), now: now
        )
        return filter.sortsByTokens ? entries.sorted { ($0.tokens ?? -1) > ($1.tokens ?? -1) } : entries
    }

    /// A list entry, or a session folded inside one.
    func sessionEntry(id: String, in period: UsagePeriodKey, now: Date) -> SessionListEntry? {
        if let entry = sessionEntries(in: period, now: now).first(where: { $0.id == id }) { return entry }
        let usage = displayPeriod(period)
        return usage.sessions?[id].map { SessionListEntry(id: id, session: usage.sessionWithActivity(id, $0, now: now), reviews: []) }
    }

    private var surfacePeriods: [String: UsagePeriod] = [:]

    private func surfaceStats(_ original: HubStats) -> HubStats {
        var snapshot = original
        for key in [UsagePeriodKey.today, .month] {
            guard let projected = surfacePeriods[key.rawValue],
                  let omitted = projected.sessionDetailsOmitted else { continue }
            snapshot.periods?[key.rawValue] = projected
            snapshot.sessionDetailsOmitted?[key.rawValue] = omitted
        }
        return snapshot
    }

    func systemSurfaceSnapshot(limitProviderOrder: [String], hiddenLimitProviders: Set<String>, showSessionNames: Bool = false) -> TokenMonitorSharedPayload.Snapshot? {
        guard configuration != nil, let stats else { return nil }
        return .make(stats: surfaceStats(stats), history: currentHistory, limitProviderOrder: limitProviderOrder,
                     hiddenLimitProviders: hiddenLimitProviders, showSessionNames: showSessionNames)
    }

    func liveOutputRate(at date: Date = .now) -> LiveTokenRateTracker.Reading? {
        guard stats != nil else { return nil }
        return liveRateTracker.reading(at: date)
    }

    private func projectModelNames() {
        guard let stats else { displayPeriods = [:]; return }
        var periods = stats.periods ?? [:]
        var recoveredOwners: [String: [String: [String]]] = [:]
        for (name, omitted) in stats.sessionDetailsOmitted ?? [:] {
            periods[name]?.sessionDetailsOmitted = omitted
        }
        for key in fixedReadings.keys {
            guard let reading = cachedRange(key) else { continue }
            if key.isFixed {
                periods[key.rawValue] = reading.aggregate
            } else {
                var recovered = stats
                recoveredOwners[key.rawValue] = recovered.recoverPeriodDetails(key, readings: reading.devices)
                periods[key.rawValue] = recovered.periods?[key.rawValue]
            }
        }
        surfacePeriods = periods
        if !pagedProjects.isEmpty {
            let revisions = eligibleProjectRevisions
            pagedProjects = pagedProjects.filter { revisions[$0.key] == $0.value.revision }
        }
        if !pagedProjects.isEmpty, var all = periods["allTime"] {
            var projects = all.projects ?? [:]
            for cached in pagedProjects.values {
                for (key, row) in cached.rows {
                    if projects[key] == nil { projects[key] = row } else { projects[key]?.add(row) }
                }
            }
            all.projects = projects
            periods["allTime"] = all
        }
        let allPeriods = Array(periods.values) + (stats.devices ?? []).flatMap { Array(($0.periods ?? [:]).values) }
        let modelIDs = allPeriods.flatMap { period in
            let projectModels = (period.projects ?? [:]).values.flatMap { Array(($0.models ?? [:]).keys) }
            let sessionModels = (period.sessions ?? [:]).values.flatMap { Array(($0.models ?? [:]).keys) + [$0.latestModel].compactMap { $0 } }
            return Array((period.models ?? [:]).keys) + sessionModels + projectModels
        }
        let botIDs = SessionListEntry.grokBotIDs(stats.periods ?? [:], authoritative: stats.grokBotSessionIds)
        let resolver = modelAliases.resolver(modelIDs: modelIDs)
        let deviceNames = Dictionary((stats.devices ?? []).map { ($0.id, $0.displayName) }, uniquingKeysWith: { first, _ in first })
        displayPeriods = [:]
        for (name, period) in periods {
            var owners = recoveredOwners[name] ?? [:]
            for device in stats.devices ?? [] {
                for key in device.periods?[name]?.sessions?.keys ?? Dictionary<String, SessionUsage>().keys {
                    owners[key, default: []].append(device.id)
                }
            }
            var result = period
            result.projects = period.projects?.mapValues { project in
                var row = project
                row.models = ModelAliasSettings.fold(project.models, using: resolver)
                return row
            }
            result.models = ModelAliasSettings.fold(period.models, using: resolver)
            result.modelCosts = ModelAliasSettings.fold(period.modelCosts, using: resolver)
            result.modelUnpricedTokens = ModelAliasSettings.fold(period.modelUnpricedTokens, using: resolver)
            result.sessions = period.sessions?.map { key, session in
                var result = session
                if let ids = owners[key] {
                    result.sourceDeviceID = ids.count == 1 ? ids[0] : nil
                    result.sourceDeviceName = result.sourceDeviceID.flatMap { deviceNames[$0] }
                }
                if session.client == "cursor" {
                    result.grokBotSession = session.isGrokBot(key: key) || botIDs.contains(session.identityKey(fallback: key))
                }
                result.latestModel = session.latestModel.map { resolver[$0] ?? $0 }
                result.models = ModelAliasSettings.fold(session.models, using: resolver)
                return (key, result)
            }.reduce(into: [String: SessionUsage]()) { $0[$1.0] = $1.1 }
            displayPeriods[name] = result
        }
    }

    private func syncModelAliases(configuration: HubConfiguration, generation: UUID) {
        let revision = stats?.syncSettingsRevisions?["modelAliases"]
        if aliasesLoaded && (revision == nil || revision == aliasRevision) { return }
        if aliasTask != nil && requestedAliasRevision == revision { return }
        aliasTask?.cancel()
        let requestID = UUID()
        aliasRequestID = requestID
        requestedAliasRevision = revision
        aliasTask = Task { [weak self, client] in
            do {
                let document = try await client.fetchModelAliases(configuration: configuration)
                guard let self, self.isCurrent(generation), self.aliasRequestID == requestID else { return }
                self.aliasTask = nil
                self.aliasRequestID = nil
                if let revision, let document, document.revision < revision { return }
                let settings = document?.value ?? ModelAliasSettings()
                let changed = self.modelAliases.modelAliases != settings.modelAliases
                    || self.modelAliases.modelAliasGrouping != settings.modelAliasGrouping
                self.modelAliases = settings
                if changed {
                    // Aliases change counter identity, so establish a fresh baseline
                    // from the latest raw snapshot before accepting more deltas.
                    self.liveRateTracker.reset()
                    if let latest = self.stats {
                        self.liveRateTracker.observe(latest, aliases: settings, at: .now)
                    }
                }
                self.aliasRevision = document?.revision ?? revision
                self.aliasesLoaded = true
                self.projectModelNames()
            } catch {
                guard let self, self.isCurrent(generation), self.aliasRequestID == requestID else { return }
                self.aliasTask = nil
                self.aliasRequestID = nil
                // Keep the last valid map. A later frame/manual refresh retries.
            }
        }
    }

    private func syncAccounts(configuration: HubConfiguration, generation: UUID) {
        guard let revision = stats?.syncSettingsRevisions?["limitAccountPresentation"],
              revision != accountPresentation?.revision, revision != requestedAccountRevision else { return }
        accountTask?.cancel()
        requestedAccountRevision = revision
        accountTask = Task { [weak self, client] in
            let document = try? await client.fetchAccountPresentation(configuration: configuration)
            guard let self, self.isCurrent(generation), self.requestedAccountRevision == revision else { return }
            self.requestedAccountRevision = nil
            guard let document, document.revision >= revision, var latest = self.stats else { return }
            self.accountPresentation = document
            latest.limits = document.apply(to: self.rawLimits)
            self.stats = latest
            await self.systemSurfaces.publish(stats: self.surfaceStats(latest), history: self.currentHistory, configuration: configuration)
        }
    }

    var currentHistory: UsageHistory {
        history ?? stats?.historyPreview ?? .empty
    }

    func configure(_ configuration: HubConfiguration?) {
        guard self.configuration != configuration || connectionTask == nil else { return }
        connectionTask?.cancel()
        connectionTask = nil
        historyTask?.cancel()
        historyTask = nil
        historyRequestID = nil
        requestedHistoryRevision = nil
        connectionNoticeTask?.cancel()
        connectionNoticeTask = nil
        pendingFailure = nil
        connectionNoticePhase = .live
        generation = UUID()
        pagedProjects = [:]
        fixedReadings = [:]
        surfacePeriods = [:]
        publication = 0
        refreshID = nil
        isRefreshing = false
        self.configuration = configuration
        accountTask?.cancel()
        accountTask = nil
        accountPresentation = nil
        requestedAccountRevision = nil
        rawLimits = nil
        subscriptions.configure(configuration)
        aliasTask?.cancel()
        aliasTask = nil
        aliasRequestID = nil
        aliasRevision = nil
        requestedAliasRevision = nil
        aliasesLoaded = false
        modelAliases = ModelAliasSettings()
        displayPeriods = [:]
        liveRateTracker.reset()
        stats = nil
        history = nil
        historyRevision = nil
        phase = configuration == nil ? .idle : .connecting
        systemSurfaces.configure(configuration)
        guard let configuration else { return }
        let generation = generation
        connectionTask = Task { [weak self] in
            await self?.connectionLoop(configuration: configuration, generation: generation)
        }
    }

    func refresh() async {
        guard let configuration, !isRefreshing else { return }
        let generation = generation
        let publication = publication
        rangeRefresh += 1
        let id = UUID()
        refreshID = id
        isRefreshing = true
        defer {
            if refreshID == id { isRefreshing = false; refreshID = nil }
        }
        do {
            let incoming = try await client.fetchStats(configuration: configuration)
            // A newer stream frame wins over an older in-flight manual fetch.
            guard isCurrent(generation), self.publication == publication else { return }
            await accept(incoming, configuration: configuration, generation: generation)
        } catch {
            guard isCurrent(generation), self.publication == publication else { return }
            phase = .failed(error.localizedDescription)
        }
    }

    private func isCurrent(_ generation: UUID) -> Bool {
        self.generation == generation && !Task.isCancelled
    }

    private func connectionLoop(configuration: HubConfiguration, generation: UUID) async {
        var retrySeconds = 1.0
        while isCurrent(generation) {
            do {
                // Before the first reading, a retry leaves the failure on screen
                // instead of swapping the page for its loading state and back.
                if stats != nil { phase = .connecting }
                let publication = publication
                let incoming = try await client.fetchStats(configuration: configuration)
                guard isCurrent(generation) else { return }
                if self.publication == publication {
                    await accept(incoming, configuration: configuration, generation: generation)
                }
                guard isCurrent(generation) else { return }
                let stream = await client.statsStream(configuration: configuration)
                for try await update in stream {
                    guard isCurrent(generation) else { return }
                    await accept(update, configuration: configuration, generation: generation)
                    retrySeconds = 1
                }
                throw HubClientError.streamEnded
            } catch {
                guard isCurrent(generation) else { return }
                phase = .failed(error.localizedDescription)
                do {
                    try await Task.sleep(for: .seconds(retrySeconds))
                    retrySeconds = min(30, retrySeconds * 2)
                } catch { return }
            }
        }
    }

    private func accept(
        _ incoming: HubStats,
        configuration: HubConfiguration,
        generation: UUID
    ) async {
        guard isCurrent(generation) else { return }
        publication += 1
        let publication = publication
        liveRateTracker.observe(incoming, aliases: modelAliases, at: .now)
        rawLimits = incoming.limits
        var projected = incoming
        projected.includePendingActivity()
        projected.limits = accountPresentation?.apply(to: rawLimits) ?? rawLimits
        stats = projected
        syncAccounts(configuration: configuration, generation: generation)
        projectModelNames()
        syncModelAliases(configuration: configuration, generation: generation)
        subscriptions.observe(revision: incoming.subscriptionsUpdatedAt)
        phase = .live
        // Publish stats immediately; history must not block fresh usage or widgets.
        await systemSurfaces.publish(stats: surfaceStats(projected), history: currentHistory, configuration: configuration)
        guard isCurrent(generation), self.publication == publication else { return }
        let needsHistory = history == nil || incoming.historyRevision != historyRevision
        guard needsHistory else { return }
        if historyTask != nil, requestedHistoryRevision == incoming.historyRevision { return }
        historyTask?.cancel()
        let requestID = UUID()
        historyRequestID = requestID
        requestedHistoryRevision = incoming.historyRevision
        historyTask = Task { [weak self, client] in
            do {
                let loaded = try await client.fetchHistory(configuration: configuration)
                guard let self, self.isCurrent(generation), self.historyRequestID == requestID else { return }
                self.history = loaded
                self.historyRevision = incoming.historyRevision
                self.historyTask = nil
                self.historyRequestID = nil
                // Use the latest usage/freshness frame, never the frame that started history.
                if let latest = self.stats {
                    await self.systemSurfaces.publish(stats: self.surfaceStats(latest), history: loaded, configuration: configuration)
                }
            } catch {
                guard let self, self.isCurrent(generation), self.historyRequestID == requestID else { return }
                self.historyTask = nil
                self.historyRequestID = nil
                // Leave the revision unacknowledged so the next frame can retry.
                self.history = self.stats?.historyPreview ?? self.history
            }
        }
    }

}

extension TokenMonitorStore {
    static var preview: TokenMonitorStore {
        let store = TokenMonitorStore()
        store.stats = .sample
        store.history = .sample
        store.phase = .live
        return store
    }

    #if DEBUG
    func showSample(_ sample: HubStats) {
        stats = sample
        projectModelNames()
    }

    /// Two readings a moment apart, as devices generating output would send.
    func showSampleSpeed() {
        guard var stats else { return }
        // Devices that time their output also give the day an average.
        stats.periods?["today"]?.timedOutputTokens = 842_000
        stats.periods?["today"]?.timedDurationMs = 10_000_000
        showSample(stats)
        for (elapsed, output) in [(-1.0, 0.0), (0, 1_440)] {
            stats.devices = stats.devices?.enumerated().map { index, device in
                let speed = [0.123, 0.066, 0.062][index % 3]
                var today = UsagePeriod.unknown, device = device
                (today.timedTokens, today.timedOutputTokens, today.timedDurationMs) = (output, output, output / speed)
                today.modelThroughput = [index == 0 ? "claude-opus-4-8" : "gpt-5.5":
                    ModelThroughput(timedTokens: output, timedOutputTokens: output, timedDurationMs: output / speed)]
                device.periods = ["today": today]
                return device
            }
            liveRateTracker.observe(stats, at: .now.addingTimeInterval(elapsed))
        }
    }
    #endif
}
