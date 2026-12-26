import SwiftUI

extension EnvironmentValues {
    /// Beyond XL the three columns don't leave enough of each name to tell
    /// projects apart. The rows also describe links VoiceOver can't read from Canvas.
    var liveFlowUsesRows: Bool { dynamicTypeSize > .xLarge || accessibilityVoiceOverEnabled }
}

/// The headline and flow share one pass over today's sessions, independent of Attribution.
struct InsightsLiveSection: View {
    @Environment(TokenMonitorStore.self) private var store
    @Environment(\.locale) private var locale

    var body: some View {
        let locale = locale
        SessionTimeline(period: .today, selection: locale) { source, now in
            LiveFlowGraph.make(
                entries: source.entries(now: now), usage: source.usage,
                devices: source.stats?.usageDevices(for: .today, now: now) ?? [],
                period: .today, now: now, locale: locale
            )
        } content: { graph, now in
            VStack(alignment: .leading, spacing: DesignTokens.sectionSpacing) {
                TodayUsageCard(running: graph.totals.running)
                if !graph.isEmpty {
                    PageSection {
                        SectionHeader(title: "Live Flow") { Text(UsagePeriodKey.today.title) }
                    } content: {
                        LiveFlowView(graph: graph, speeds: speeds(at: now))
                    }
                }
            }
        }
    }

    private func speeds(at date: Date) -> [String: Double] {
        guard store.phase == .live, store.stats?.allSourcesStale != true else { return [:] }
        let reading = store.liveOutputRate(at: date)
        return Dictionary((reading?.devices ?? []).map { device in
            let duration = device.models.reduce(0) { $0 + $1.timedDuration }
            return (device.id, duration > 0 ? device.models.reduce(0) { $0 + $1.timedOutput } / duration * 1_000 : 0)
        }, uniquingKeysWith: +)
    }
}
