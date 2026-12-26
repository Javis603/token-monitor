import SwiftUI

/// Recent sessions plus everything still active, on the 30-second activity
/// clock. All-time carries no session list, so Total falls back to today.
struct SessionsPreviewSection: View {
    @Environment(AppPreferences.self) private var preferences
    @Environment(TokenMonitorStore.self) private var store
    let showAll: () -> Void

    var body: some View {
        let period = store.sessionsPeriod
        let limit = preferences.homeCount("session")
        SessionTimeline(period: period, selection: limit) { source, now in
            SessionPreviewPresentation.make(source.entries(now: now), now: now, limit: limit)
        } content: { preview, now in
            let usage = store.displayPeriod(period)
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
                    CardRows(items: preview.rows) { entry in
                        NavigationLink(value: AppRoute.session(id: entry.id)) {
                            SessionRow(entry: entry, now: now, style: .overview)
                        }
                        .buttonStyle(.plain)
                        .navigationLinkIndicatorVisibility(.visible)
                    }
                }
            }
        }
    }
}
