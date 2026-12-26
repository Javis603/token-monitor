import SwiftUI

/// Recent sessions plus everything still active, on the 30-second activity
/// clock. All-time carries no session list, so Total falls back to today.
struct SessionsPreviewSection: View {
    @Environment(AppPreferences.self) private var preferences
    @Environment(TokenMonitorStore.self) private var store
    let showAll: () -> Void

    var body: some View {
        TimelineView(.periodic(from: .now, by: 30)) { timeline in
            let period = store.sessionsPeriod
            let usage = store.displayPeriod(period)
            let preview = SessionPreviewPresentation.make(
                store.sessionEntries(in: period, now: timeline.date),
                now: timeline.date,
                limit: preferences.homeCount("session")
            )
            PageSection {
                SectionHeader(title: "Sessions", action: showAll) {
                    if preview.running > 0 {
                        Label {
                            Text("\(preview.running) running")
                        } icon: {
                            Circle().fill(DesignTokens.running).frame(width: 6, height: 6)
                        }
                    }
                }
            } content: {
                if preview.rows.isEmpty {
                    CardPlaceholder(title: usage.lacksSessionDetails(for: period) ? "Session details unavailable" : "No sessions in this period",
                                    systemImage: "bubble.left.and.bubble.right")
                } else {
                    let maximum = UsageRowPresentation.maximum(preview.rows.map(\.tokens))
                    CardRows(items: preview.rows) { entry in
                        NavigationLink(value: AppRoute.session(id: entry.id)) {
                            SessionRow(entry: entry, maximum: maximum, now: timeline.date, compact: true)
                        }
                        .buttonStyle(.plain)
                        .navigationLinkIndicatorVisibility(.visible)
                    }
                }
            }
        }
    }
}
