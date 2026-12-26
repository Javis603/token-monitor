import SwiftUI

/// Pages pushed onto a tab's navigation stack.
enum AppRoute: Hashable {
    case trend
    case tools
    case models
    case devices
    case projects
    /// Without a period these follow the selected one.
    case project(String, period: UsagePeriodKey? = nil)
    case session(id: String, period: UsagePeriodKey? = nil)
    case subscriptions
    case subscription(id: String)
    case hub
    case liveActivity
    case widgets

    init?(sampleName: String) {
        switch sampleName {
        case "trend": self = .trend
        case "tools": self = .tools
        case "models": self = .models
        case "devices": self = .devices
        case "projects": self = .projects
        case "subscriptions": self = .subscriptions
        case "hub": self = .hub
        case "live-activity": self = .liveActivity
        case "widgets": self = .widgets
        default: return nil
        }
    }

    @ViewBuilder var destination: some View {
        switch self {
        case .trend: TrendDetailView()
        case .tools: BreakdownDetailView(kind: .tool)
        case .models: BreakdownDetailView(kind: .model)
        case .devices: DevicesView()
        case .projects: ProjectsView()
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
