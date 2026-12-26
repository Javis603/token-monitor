import SwiftUI

extension EnvironmentValues {
    /// Beyond XL the three columns don't leave enough of each name to tell
    /// projects apart. The rows also describe links VoiceOver can't read from Canvas.
    var liveFlowUsesRows: Bool { dynamicTypeSize > .xLarge || accessibilityVoiceOverEnabled }
}

/// Insights' Live Flow. It is about work under way, so it reads today whatever
/// period is selected, on the 30-second activity clock sessions use.
struct LiveFlowSection: View {
    @Environment(TokenMonitorStore.self) private var store
    @Environment(\.locale) private var locale

    var body: some View {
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
