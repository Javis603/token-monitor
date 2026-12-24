#if DEBUG
import Foundation
import WidgetKit

/// Fixture-backed app state for `--sample-data`; see `LaunchOptions`. Nothing
/// here reads a Hub or changes the user's stored connection.
enum SampleEnvironment {
    private static var stats: HubStats {
        LaunchOptions.has("sample-limit-layout") ? .sampleLimitLayout : .sample
    }

    static func makeStore() -> TokenMonitorStore {
        let store = TokenMonitorStore.preview
        if LaunchOptions.has("sample-loading") {
            store.stats = nil
            store.phase = .connecting
            return store
        }
        var stats = stats
        if LaunchOptions.has("sample-empty-sessions") {
            replaceSessions(in: &stats) { _ in [:] }
        } else if let count = LaunchOptions.value("sample-many-sessions").flatMap(Int.init) {
            let generated = manySessions(count, now: .now)
            replaceSessions(in: &stats) { _ in generated }
        } else {
            showWorkInProgress(in: &stats, now: .now)
        }
        store.showSample(stats)
        if let period = LaunchOptions.value("sample-period").flatMap(UsagePeriodKey.init(rawValue:)) {
            store.selectedPeriod = period
        }
        store.subscriptions.show(subscriptions(now: .now))
        if LaunchOptions.has("sample-live-speed") { store.showSampleSpeed() }
        return store
    }

    /// A running plan, a switched one, a custom service and top-ups.
    private static func subscriptions(now: Date) -> SubscriptionDocument {
        func day(_ offset: Double) -> String { BillingDay.string(from: now.addingTimeInterval(offset * 86_400)) }
        let json = """
        {"version": 2, "updatedAt": "\(day(0))", "subscriptions": [
          {"id": "a", "provider": "claude", "currency": "USD", "binding": {"accountEmail": "sample@example.com"}, "periods": [
            {"planName": "Pro", "amountMinor": 2000, "currency": "USD", "interval": "month", "intervalCount": 1, "startDate": "\(day(-200))", "endDate": "\(day(-80))"},
            {"planName": "Max 5x", "amountMinor": 10000, "currency": "USD", "interval": "month", "intervalCount": 1, "startDate": "\(day(-80))", "autoRenew": true}]},
          {"id": "b", "provider": "codex", "currency": "USD", "periods": [
            {"planName": "Plus", "amountMinor": 2000, "currency": "USD", "interval": "month", "intervalCount": 1, "startDate": "\(day(-20))", "autoRenew": false}]},
          {"id": "c", "provider": "custom", "customName": "Cloud GPU", "currency": "EUR", "note": "Shared with the team", "periods": [
            {"planName": "Annual", "amountMinor": 24000, "currency": "EUR", "interval": "year", "intervalCount": 1, "startDate": "\(day(-90))", "autoRenew": true}]},
          {"id": "d", "provider": "deepseek", "kind": "topup", "currency": "CNY", "topUps": [
            {"id": "1", "date": "\(day(-2))", "amountMinor": 5000}, {"id": "2", "date": "\(day(-40))", "amountMinor": 10000}]}
        ]}
        """
        return try! JSONDecoder().decode(SubscriptionDocument.self, from: Data(json.utf8))
    }

    /// Three devices working on four projects, so every link of Live Flow is seen.
    private static func showWorkInProgress(in stats: inout HubStats, now: Date) {
        let rows: [(device: Int, client: String, model: String, project: String, title: String, tokens: Double, cost: Double, minutes: Double, ended: Bool)] = [
            (0, "claude", "claude-opus-4-8", "checkout-web", "Migrate checkout to server actions", 34_800_000, 32.10, 1, false),
            (0, "codex", "gpt-5.5", "checkout-web", "Fix checkout snapshot tests", 46_300_000, 36.40, 2, false),
            (1, "hermes", "gemini-2.5-pro", "mobile-app", "Profile Android cold starts", 9_200_000, 6.72, 3, false),
            (2, "codex", "gpt-5.6-sol", "data-pipeline", "Audit warehouse schema", 38_100_000, 30.25, 4, false),
            (2, "opencode", "glm-5.1", "checkout-web", "Verify checkout rollback", 4_964_772, 3.65, 34, true),
            (1, "claude", "claude-opus-4-8", "token-monitor", "Refactor billing calendar state", 12_200_000, 11.20, 52, true),
            (0, "codex", "gpt-5.5", "token-monitor", "Refine usage dashboard", 19_600_000, 15.76, 95, true)
        ]
        let hosts = [("macbook-pro", "MacBook Pro", "darwin-arm64", "macOS", "26.0"), ("mac-mini", "Mac mini", "darwin-arm64", "macOS", "26.0"),
                     ("windows-pc", "Windows PC", "win32-x64", "Windows", "11 24H2")]
        func summary(_ chosen: [Int]) -> (sessions: [String: SessionUsage], projects: [String: ProjectUsage]) {
            var sessions: [String: SessionUsage] = [:], projects: [String: ProjectUsage] = [:]
            for index in chosen {
                let row = rows[index], last = now.addingTimeInterval(-row.minutes * 60)
                sessions["\(row.client):work-\(index)"] = SessionUsage(
                    client: row.client, sessionId: "work-\(index)", title: row.title, projectLabel: LaunchOptions.has("sample-no-projects") ? nil : row.project, totalTokens: row.tokens,
                    costUsd: row.cost, messageCount: 40 + index * 13, lastUsedAt: last.formatted(.iso8601),
                    startedAt: last.addingTimeInterval(-7_200).formatted(.iso8601), models: [row.model: row.tokens], turnEnded: row.ended, latestModel: row.model
                )
                let usage = ProjectUsage(label: row.project, tokens: row.tokens, clients: [row.client: row.tokens], models: [row.model: row.tokens])
                if projects[row.project] == nil { projects[row.project] = usage } else { projects[row.project]?.add(usage) }
            }
            return (sessions, projects)
        }
        let all = summary(Array(rows.indices))
        stats.periods = stats.periods?.mapValues { period in
            var period = period
            (period.sessions, period.projects) = (all.sessions, all.projects)
            return period
        }
        stats.devices = hosts.enumerated().map { index, host in
            let chosen = rows.indices.filter { rows[$0].device == index }
            let own = summary(chosen), clients = chosen.reduce(into: [String: Double]()) { $0[rows[$1].client, default: 0] += rows[$1].tokens }
            var usage = UsagePeriod(totalTokens: chosen.reduce(0) { $0 + rows[$1].tokens }, costUsd: chosen.reduce(0) { $0 + rows[$1].cost },
                                    cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, clients: clients, clientCosts: [:])
            (usage.sessions, usage.projects) = (own.sessions, own.projects)
            return DeviceSnapshot(deviceId: host.0, name: host.1, hostname: host.0, platform: host.2, osName: host.3, osVersion: host.4,
                                  agentVersion: "0.113.0", updatedAt: now.formatted(.iso8601), receivedAt: now.formatted(.iso8601), ageMs: 12_000, stale: false,
                                  periods: ["today": usage, "month": usage, "allTime": usage])
        }
    }

    static func manySessions(_ count: Int, now: Date) -> [String: SessionUsage] {
        let clients = ["codex", "claude", "opencode", "gemini", "cursor"]
        let models = ["gpt-5.5", "claude-opus-4-8", "glm-5.1", "gemini-3-pro", "claude-sonnet-4-6"]
        return Dictionary(uniqueKeysWithValues: (0 ..< count).map { index in
            let kind = index % clients.count
            let id = "sample-\(index)"
            let last = now.addingTimeInterval(-Double(index) * 420)
            var session = SessionUsage(
                client: clients[kind], sessionId: id, title: "Sample session \(index + 1)",
                projectLabel: "project-\(index % 12)", totalTokens: Double(1 + (index * 7919) % 9_000) * 10_000,
                costUsd: Double((index * 31) % 900) / 10, messageCount: 20 + index % 300,
                lastUsedAt: last.formatted(.iso8601),
                startedAt: last.addingTimeInterval(-5_400).formatted(.iso8601),
                models: [models[kind]: Double(1 + (index * 7919) % 9_000) * 10_000], turnEnded: index > 3
            )
            if index % 6 == 5 { session.parentSessionId = "sample-\(index - 5)"; session.parentClient = clients[(index - 5) % clients.count] }
            return ("\(clients[kind]):\(id)", session)
        })
    }

    private static func replaceSessions(in stats: inout HubStats,
                                        _ make: ([String: SessionUsage]) -> [String: SessionUsage]) {
        stats.periods = stats.periods?.mapValues { period in
            var period = period
            period.sessions = make(period.sessions ?? [:])
            return period
        }
    }

    /// Feeds the widgets, and a Live Activity when `--sample-live-activity` asks.
    static func publish(to snapshotStore: SharedSnapshotStore, preferences: AppPreferences,
                        liveActivity: LiveActivityController) async {
        var snapshot = TokenMonitorSharedPayload.Snapshot.make(stats: stats, history: .sample)
        try? snapshotStore.updateSnapshot(snapshot)
        try? snapshotStore.updatePreferences(preferences.sharedPreferences)
        WidgetCenter.shared.reloadAllTimelines()

        guard LaunchOptions.has("sample-live-activity") else { return }
        if LaunchOptions.has("sample-live-single") {
            snapshot.agents = .init(running: 1, clients: ["codex"])
        }
        preferences.liveLayout = overriddenLayout(preferences.liveLayout)
        var shared = preferences.sharedPreferences
        shared.liveActivityEnabled = true
        try? snapshotStore.updatePreferences(shared)
        await liveActivity.setEnabled(true, snapshot: snapshot, preferences: shared)
    }

    private static func overriddenLayout(_ layout: LiveActivityLayout) -> LiveActivityLayout {
        func option<Style: RawRepresentable>(_ name: String, _: Style.Type = Style.self) -> Style?
        where Style.RawValue == String {
            LaunchOptions.value("sample-live-\(name)").flatMap { Style(rawValue: $0) }
        }
        var layout = layout
        if LaunchOptions.has("sample-live-single") { layout.mode = .automatic }
        layout.compactLeading.style = option("leading") ?? layout.compactLeading.style
        layout.compactTrailing.style = option("trailing") ?? layout.compactTrailing.style
        layout.minimal = option("minimal") ?? layout.minimal
        layout.expanded = option("expanded") ?? layout.expanded
        layout.lockScreen = option("lock") ?? layout.lockScreen
        return layout
    }
}
#endif
