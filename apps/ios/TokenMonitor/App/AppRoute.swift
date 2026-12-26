import SwiftUI

/// Pages pushed onto a tab's navigation stack.
enum AppRoute: Hashable {
    case trend(TrendRange, UsageMetric)
    case dailyBreakdown(TrendRange, UsageMetric)
    case monthlyHistory
    case attribution(AttributionGroup, UsageMetric)
    /// Without a period these follow the selected one.
    case project(String, period: UsagePeriodKey? = nil)
    case session(id: String, period: UsagePeriodKey? = nil)
    case subscriptions
    case subscription(id: String)
    case hub
    case liveActivity
    case widgets

    @ViewBuilder var destination: some View {
        switch self {
        case let .trend(range, metric): TrendDetailView(range: range, metric: metric)
        case let .dailyBreakdown(range, metric): DailyBreakdownView(range: range, metric: metric)
        case .monthlyHistory: MonthlyHistoryView()
        case let .attribution(group, metric):
            switch group {
            case .tools: BreakdownDetailView(kind: .tool, metric: metric)
            case .models: BreakdownDetailView(kind: .model, metric: metric)
            case .devices: DevicesView(metric: metric)
            case .projects: ProjectsView(metric: metric)
            }
        case let .project(key, period): ProjectDetailView(projectKey: key, period: period)
        case let .session(id, period): SessionDetailView(entryID: id, period: period)
        case .subscriptions: SubscriptionsView()
        case let .subscription(id): SubscriptionDetailView(recordID: id)
        case .hub: HubConnectionView()
        case .liveActivity: LiveActivitySettingsView()
        case .widgets: WidgetSettingsView()
        }
    }
}
