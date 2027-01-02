import SwiftUI

/// Group, search and rank an immutable Hub reading off the UI thread. The
/// clock also refreshes activity leases when no new readings arrive.
struct SessionTimeline<Selection: Equatable, Value: Sendable, Content: View>: View {
    @Environment(TokenMonitorStore.self) private var store
    let period: UsagePeriodKey
    let selection: Selection
    let prepare: @Sendable (SessionSource, Date) -> Value
    @ViewBuilder let content: (Value, Date) -> Content

    private struct Request: Equatable {
        let hub: UUID
        let revision: Int
        let period: UsagePeriodKey
        let selection: Selection
        let tick: Date
    }

    @State private var start = Date()
    @State private var result: (request: Request, value: Value, date: Date)?

    var body: some View {
        TimelineView(.periodic(from: start, by: 30)) { timeline in
            let request = Request(hub: store.generation, revision: store.sessionRevision,
                                  period: period, selection: selection, tick: timeline.date)
            ZStack(alignment: .topLeading) {
                // Keep the previous reading during a refresh, never across Hubs or periods.
                if let result, result.request.hub == request.hub, result.request.period == period {
                    content(result.value, result.date)
                } else {
                    VStack(alignment: .leading, spacing: 12) {
                        Capsule().frame(width: 104, height: 16)
                        RoundedRectangle(cornerRadius: DesignTokens.cardRadius).frame(height: 144)
                    }
                    .foregroundStyle(.quaternary)
                    .accessibilityHidden(true)
                }
            }
            .task(id: request) {
                let now = Date()
                let source = store.sessionSource(in: period)
                let value = await source.prepared(at: now, using: prepare)
                guard !Task.isCancelled, store.generation == request.hub,
                      store.sessionRevision == request.revision else { return }
                result = (request, value, now)
            }
        }
    }
}
