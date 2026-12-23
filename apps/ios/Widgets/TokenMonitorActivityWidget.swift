import ActivityKit
import SwiftUI
import WidgetKit

// Rendering lives in Shared/ActivityViews.swift so the Settings customizer and
// the running activity draw the same pixels. The pushed state carries data
// only; the layout, currency and language come from the app group, so the
// device decides presentation whichever Hub sent the update.
struct TokenMonitorActivityWidget: Widget {

    var body: some WidgetConfiguration {
        ActivityConfiguration(for: TokenMonitorActivityAttributes.self) { context in
            AccessibleLockScreenActivity(context: activityContext(context))
                .widgetURL(URL(string: "tokenmonitor://overview"))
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
                ActivityCompactItemView(context: activity, slot: activity.layout.compactLeading)
                    .environment(\.locale, activity.locale)
            } compactTrailing: {
                ActivityCompactItemView(context: activity, slot: activity.layout.compactTrailing)
                    .environment(\.locale, activity.locale)
            } minimal: {
                ActivityMinimalView(context: activity)
                    .environment(\.locale, activity.locale)
            }
            .keylineTint(ActivityPalette.quotaTint(activity.reading(activity.layout.compactLeading.source)?.quota.providerID))
            .widgetURL(URL(string: "tokenmonitor://overview"))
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
                || context.state.sourceStale == true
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
