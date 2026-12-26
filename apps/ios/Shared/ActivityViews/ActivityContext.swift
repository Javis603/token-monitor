import SwiftUI

struct ActivityContext {
    let state: ActivityState
    let locale: Locale
    let isStale: Bool

    init(state: ActivityState, preferences: TokenMonitorSharedPayload.Preferences, isStale: Bool, now: Date = .now) {
        // Respect the latest privacy preference even when showing an older snapshot.
        self.state = preferences.showSessionNames ? state : state.hidingNames()
        locale = Self.locale(for: preferences.languageCode ?? "auto")
        self.isStale = isStale || state.sourceStale || state.updatedAt > now
            || now.timeIntervalSince(state.updatedAt) >= 900
    }

    var agents: ActivityState.Agents {
        isStale ? .init(running: 0, clients: [], incomplete: true) : state.agents
    }

    var rows: [ActivityState.Row] {
        agents.incomplete == true ? [] : agents.rows ?? []
    }

    static func locale(for languageCode: String) -> Locale {
        switch languageCode {
        case "en": Locale(identifier: "en")
        case "zh-TW": Locale(identifier: "zh-Hant")
        case "zh-CN": Locale(identifier: "zh-Hans")
        case "ja": Locale(identifier: "ja")
        case "ko": Locale(identifier: "ko")
        default: .autoupdatingCurrent
        }
    }
}
