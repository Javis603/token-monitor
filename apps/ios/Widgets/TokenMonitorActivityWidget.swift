import ActivityKit
import SwiftUI
import WidgetKit

struct TokenMonitorActivityWidget: Widget {

    var body: some WidgetConfiguration {
        ActivityConfiguration(for: TokenMonitorActivityAttributes.self) { context in
            AccessibleLockScreenActivity(context: activityContext(context))
                .widgetURL(URL(string: "tokenmonitor://sessions/live"))
        } dynamicIsland: { context in
            let activity = activityContext(context)
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    ActivityExpandedLeading(context: activity)
                        .environment(\.locale, activity.locale)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    ActivityExpandedTrailing(context: activity)
                        .environment(\.locale, activity.locale)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    ActivityExpandedBottom(context: activity)
                        .environment(\.locale, activity.locale)
                }
            } compactLeading: {
                ActivityAgentIcons(agents: activity.agents)
                    .environment(\.locale, activity.locale)
            } compactTrailing: {
                ActivityWorkStatus(agents: activity.agents, updatedAt: activity.state.updatedAt, isStale: activity.isStale)
                    .environment(\.locale, activity.locale)
            } minimal: {
                ActivityMinimalView(context: activity)
                    .environment(\.locale, activity.locale)
            }
            .keylineTint((activity.agents.waiting ?? 0) > 0 ? .orange : ActivityPalette.quotaTint(activity.agents.clients.first))
            .widgetURL(URL(string: "tokenmonitor://sessions/live"))
        }
    }

    private func activityContext(
        _ context: ActivityViewContext<TokenMonitorActivityAttributes>
    ) -> ActivityContext {
        let preferences = (try? SharedSnapshotStore().load().preferences) ?? .default
        return ActivityContext(
            state: context.state,
            preferences: preferences,
            isStale: context.isStale
        )
    }
}

private struct AccessibleLockScreenActivity: View {
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    let context: ActivityContext
    var body: some View {
        ActivityLockScreenView(context: context)
            .environment(\.locale, context.locale)
            .activityBackgroundTint(reduceTransparency ? nil : .clear)
    }
}
