import Foundation

/// Where work is happening: devices, the projects they work on and the
/// sessions inside those. Desktop's Live Flow, cut to what fits a phone.
///
/// Sessions carry no project unless the collector shares project names. The
/// middle column then holds tools, which every session has.
nonisolated struct LiveFlowGraph: Equatable, Sendable {
    struct Capacity: Sendable {
        var devices = 3, hubs = 4, sessions = 4
    }

    struct Device: Identifiable, Equatable, Sendable {
        let id: String
        let name: String
        let platform: String?
        let tokens: Double?
        let isStale: Bool
        /// Sessions running or waiting on it now.
        var active = 0
    }

    struct Hub: Identifiable, Equatable, Sendable {
        enum Kind: Equatable, Sendable { case project(key: String?), tool(String) }
        let id: String
        let kind: Kind
        let title: String
        var tokens = 0.0
        var clients: [String: Double] = [:]
        var active = 0
    }

    struct Session: Identifiable, Equatable, Sendable {
        let id: String
        let hub: String?
        let title: String
        let client: String
        let tokens: Double?
        let state: SessionActivityState

        var isActive: Bool { state == .running || state == .waiting }
    }

    struct Link: Identifiable, Equatable, Sendable {
        let from: String
        let to: String
        var tokens = 0.0
        /// Tools active on the link; its color when none is.
        var clients: [String] = []
        var isActive = false
        /// Weight against the busiest link beside it.
        var share = 0.0

        var id: String { "\(from)→\(to)" }
    }

    var devices: [Device] = []
    var hubs: [Hub] = []
    var sessions: [Session] = []
    var deviceLinks: [Link] = []
    var sessionLinks: [Link] = []
    /// Everything in the period, including what did not fit.
    var totals = (devices: 0, hubs: 0, sessions: 0, running: 0)
    var groupsByTool = false

    var isEmpty: Bool { sessions.isEmpty && hubs.isEmpty }
    var hasLiveLink: Bool { deviceLinks.contains(where: \.isActive) || sessionLinks.contains(where: \.isActive) }

    /// A single project can run on several devices. Only the project is
    /// linked to all of them, not each of its sessions.
    func linkedDeviceNames(for hub: Hub) -> [String] {
        devices.filter { device in
            deviceLinks.contains { $0.from == device.id && $0.to == hub.id }
        }.map(\.name)
    }

    func sessionContext(for session: Session) -> String {
        let client = ClientPresentation.displayName(for: session.client)
        guard !groupsByTool, let hub = hubs.first(where: { $0.id == session.hub }) else { return client }
        return "\(hub.title) · \(client)"
    }

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.devices == rhs.devices && lhs.hubs == rhs.hubs && lhs.sessions == rhs.sessions
            && lhs.deviceLinks == rhs.deviceLinks && lhs.sessionLinks == rhs.sessionLinks && lhs.totals == rhs.totals
    }

    static func make(entries: [SessionListEntry], usage: UsagePeriod, devices: [DeviceSnapshot], period: UsagePeriodKey,
                     now: Date, capacity: Capacity = Capacity(), locale: Locale = .current) -> LiveFlowGraph {
        let ranked = SessionPreviewPresentation.ranked(entries, now: now)
        let entries = ranked.rows
        let byTool = !entries.contains { $0.projectLabel != nil }
        let projectKeys = Dictionary((usage.projects ?? [:]).map { (folded($0.value.label), $0.key) }, uniquingKeysWith: min)

        var hubs: [String: Hub] = [:]
        if byTool {
            for (client, tokens) in usage.clients ?? [:] where tokens > 0 {
                let hub = Hub(id: "tool:\(client)", kind: .tool(client), title: ClientPresentation.displayName(for: client),
                              tokens: tokens, clients: [client: tokens])
                hubs[hub.id] = hub
            }
        } else {
            for (key, project) in usage.projects ?? [:] where project.tokens > 0 {
                let id = "project:\(folded(project.label))"
                hubs[id] = Hub(id: id, kind: .project(key: key), title: project.label,
                               tokens: (hubs[id]?.tokens ?? 0) + project.tokens,
                               clients: project.clients.merging(hubs[id]?.clients ?? [:], uniquingKeysWith: +))
            }
        }

        func hubID(_ entry: SessionListEntry) -> String? {
            byTool ? "tool:\(entry.client)" : entry.projectLabel.map { "project:\(folded($0))" }
        }

        var activeByDevice: [String: Int] = [:]
        var deviceLinks: [String: Link] = [:]
        var measured = Set(hubs.keys)
        for entry in entries {
            guard let id = hubID(entry) else { continue }
            let isActive = [.running, .waiting].contains(entry.activityState(at: now))
            if hubs[id] == nil {
                hubs[id] = byTool
                    ? Hub(id: id, kind: .tool(entry.client), title: ClientPresentation.displayName(for: entry.client))
                    : Hub(id: id, kind: .project(key: entry.projectLabel.flatMap { projectKeys[folded($0)] }), title: entry.projectLabel ?? "")
                measured.remove(id)
            }
            if !measured.contains(id) {
                hubs[id]?.tokens += entry.tokens ?? 0
                hubs[id]?.clients[entry.client, default: 0] += entry.tokens ?? 0
            }
            if isActive { hubs[id]?.active += 1 }
            for device in entry.deviceIDs {
                if isActive { activeByDevice[device, default: 0] += 1 }
                var link = deviceLinks["\(device)→\(id)"] ?? Link(from: device, to: id)
                link.tokens += entry.tokens ?? 0
                if isActive {
                    if !link.isActive { link.clients = [] }
                    link.isActive = true
                }
                if isActive || !link.isActive, !link.clients.contains(entry.client) { link.clients.append(entry.client) }
                deviceLinks[link.id] = link
            }
        }
        // A device's own totals also reach hubs whose sessions were trimmed.
        for device in devices {
            let reading = device.period(period)
            let values = byTool
                ? (reading.clients ?? [:]).map { ("tool:\($0.key)", $0.value, [$0.key]) }
                : (reading.projects ?? [:]).values.map { ("project:\(folded($0.label))", $0.tokens, BreakdownEntry.ranked($0.clients).prefix(1).map(\.id)) }
            for (hub, tokens, clients) in values where tokens > 0 && hubs[hub] != nil {
                var link = deviceLinks["\(device.id)→\(hub)"] ?? Link(from: device.id, to: hub, clients: clients)
                link.tokens = max(link.tokens, tokens)
                deviceLinks[link.id] = link
            }
        }

        var graph = LiveFlowGraph()
        graph.groupsByTool = byTool
        let shownHubs = hubs.values
            .sorted { ($0.active, $0.tokens, $1.id) > ($1.active, $1.tokens, $0.id) }
        graph.hubs = Array(shownHubs.prefix(capacity.hubs))
        let rank = Dictionary(uniqueKeysWithValues: graph.hubs.enumerated().map { ($1.id, $0) })

        // Most relevant sessions first, then laid out beside their hubs so links rarely cross.
        graph.sessions = entries.filter { entry in hubID(entry).map { rank[$0] != nil } ?? true }
            .prefix(capacity.sessions)
            .enumerated()
            .sorted { lhs, rhs in
                let left = hubID(lhs.element).flatMap { rank[$0] } ?? .max, right = hubID(rhs.element).flatMap { rank[$0] } ?? .max
                return left == right ? lhs.offset < rhs.offset : left < right
            }
            .map { _, entry in
                Session(id: entry.id, hub: hubID(entry), title: entry.session?.displayTitle ?? entry.identity(locale: locale),
                        client: entry.client, tokens: entry.tokens, state: entry.activityState(at: now))
            }
        graph.sessionLinks = graph.sessions.compactMap { session in
            session.hub.map { Link(from: $0, to: session.id, tokens: session.tokens ?? 0, clients: [session.client], isActive: session.isActive) }
        }

        let shownDevices = devices
            .map { Device(id: $0.id, name: $0.displayName, platform: $0.platform, tokens: $0.period(period).totalTokens,
                          isStale: $0.stale == true, active: activeByDevice[$0.id] ?? 0) }
            .filter { ($0.tokens ?? 0) > 0 || $0.active > 0 }
            .sorted { ($0.active, $0.tokens ?? 0, $1.id) > ($1.active, $1.tokens ?? 0, $0.id) }
        graph.devices = Array(shownDevices.prefix(capacity.devices))
        let deviceIDs = Set(graph.devices.map(\.id))
        graph.deviceLinks = deviceLinks.values.filter { deviceIDs.contains($0.from) && rank[$0.to] != nil }.sorted { $0.id < $1.id }

        graph.totals = (shownDevices.count, hubs.count, entries.count, ranked.running)
        graph.deviceLinks = weighted(graph.deviceLinks)
        graph.sessionLinks = weighted(graph.sessionLinks)
        return graph
    }

    private static func weighted(_ links: [Link]) -> [Link] {
        let peak = links.map(\.tokens).max() ?? 0
        guard peak > 0 else { return links }
        return links.map { link in
            var link = link
            link.share = link.tokens / peak
            return link
        }
    }

    /// Project names match across devices regardless of case or stray spaces.
    private static func folded(_ label: String) -> String {
        label.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }
}

private nonisolated extension SessionListEntry {
    var sessions: [SessionUsage] { isSessionGroup ? members.map(\.session) : session.map { [$0] } ?? [] }

    var projectLabel: String? {
        sessions.lazy.compactMap { $0.projectLabel?.trimmingCharacters(in: .whitespacesAndNewlines) }.first { !$0.isEmpty }
    }

    var deviceIDs: Set<String> { Set(sessions.compactMap(\.sourceDeviceID)) }
}
