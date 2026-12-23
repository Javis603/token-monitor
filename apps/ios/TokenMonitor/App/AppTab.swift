import SwiftUI

enum AppTab: String, CaseIterable, Identifiable {
    case overview
    case limits
    case sessions
    case insights
    case settings

    var id: Self { self }

    var title: LocalizedStringKey {
        switch self {
        case .overview: "Overview"
        case .limits: "Limits"
        case .sessions: "Sessions"
        case .insights: "Insights"
        case .settings: "Settings"
        }
    }

    var image: String { "Desktop\(rawValue.capitalized)" }

    init?(url: URL) {
        guard url.scheme?.lowercased() == "tokenmonitor" else {
            return nil
        }

        switch url.host?.lowercased() {
        case "overview":
            switch url.path.lowercased() {
            case "", "/": self = .overview
            case "/sessions": self = .sessions
            default: return nil
            }
        case "sessions":
            self = .sessions
        case "limits":
            self = .limits
        case "insights":
            self = .insights
        case "settings":
            self = .settings
        default:
            return nil
        }
    }

    static func opensSessions(_ url: URL) -> Bool {
        AppTab(url: url) == .sessions
    }
}
