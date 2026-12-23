import SwiftUI

/// Pages pushed onto a tab's navigation stack.
enum AppRoute: Hashable {
    case tools
    case models
    case devices
    case projects
    case project(String)
    case session(id: String)
    case subscriptions
    case subscription(id: String)
    case hub
    case liveActivity
    case widgets

    init?(sampleName: String) {
        switch sampleName {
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
        case .tools: BreakdownDetailView(kind: .tool)
        case .models: BreakdownDetailView(kind: .model)
        case .devices: DevicesView()
        case .projects: ProjectsView()
        case let .project(key): ProjectDetailView(projectKey: key)
        case let .session(id): SessionDetailView(entryID: id)
        case .subscriptions: SubscriptionsView()
        case let .subscription(id): SubscriptionDetailView(recordID: id)
        case .hub: HubConnectionView()
        case .liveActivity: LiveActivityCustomizerView()
        case .widgets: WidgetSettingsView()
        }
    }
}
