import SwiftUI

/// Insights' Live Flow. It is about work under way, so it reads today whatever
/// period is selected, on the 30-second activity clock sessions use.
struct LiveFlowSection: View {
    @Environment(TokenMonitorStore.self) private var store
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.locale) private var locale

    var body: some View {
        // Three columns cannot hold accessibility text. The Sessions tab
        // carries the same sessions, devices and activity in rows.
        if !dynamicTypeSize.isAccessibilitySize {
            TimelineView(.periodic(from: .now, by: 30)) { timeline in
                let period = UsagePeriodKey.today
                let graph = LiveFlowGraph.make(
                    entries: store.sessionEntries(in: period, now: timeline.date), usage: store.displayPeriod(period),
                    devices: store.usageDevices(for: period), period: period, now: timeline.date, locale: locale
                )
                if !graph.isEmpty {
                    PageSection {
                        SectionHeader(title: "Live Flow") { Text(period.title) }
                    } content: {
                        LiveFlowView(graph: graph, speeds: speeds(at: timeline.date))
                            // Beyond this a name keeps too few letters to tell projects apart.
                            .dynamicTypeSize(...DynamicTypeSize.xLarge)
                    }
                }
            }
        }
    }

    private func speeds(at date: Date) -> [String: Double] {
        let reading = store.liveOutputRate(at: date)
        return Dictionary((reading?.devices ?? []).map { device in
            let duration = device.models.reduce(0) { $0 + $1.timedDuration }
            return (device.id, duration > 0 ? device.models.reduce(0) { $0 + $1.timedOutput } / duration * 1_000 : 0)
        }, uniquingKeysWith: +)
    }
}
