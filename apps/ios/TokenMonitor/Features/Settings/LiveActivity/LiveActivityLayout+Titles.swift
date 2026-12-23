import SwiftUI

extension LiveActivityLayout.CompactStyle {
    var title: LocalizedStringKey {
        switch self {
        case .ring: "Quota ring"
        case .providerIcon: "AI tool icon"
        case .appIcon: "Token Monitor"
        case .percent: "Percentage"
        case .percentReset: "Percentage + reset"
        case .reset: "Reset time"
        case .tokens: "Tokens"
        case .cost: "Cost"
        case .speed: "Speed"
        case .agents: "Running sessions"
        case .agentIcons: "Tools"
        case .activity: "Activity"
        case .none: "Empty"
        }
    }
}

extension LiveActivityLayout.MinimalStyle {
    var title: LocalizedStringKey {
        switch self {
        case .appIcon: "App icon"
        case .appRing: "Σ ring"
        case .ring: "Quota ring"
        case .percent: "Percentage"
        case .providerIcon: "AI tool icon"
        }
    }
}

extension LiveActivityLayout.ExpandedTemplate {
    var title: LocalizedStringKey {
        switch self {
        case .quota: "Limits"
        case .usage: "Usage"
        case .providers: "All providers"
        }
    }
}

extension LiveActivityLayout.LockScreenTemplate {
    var title: LocalizedStringKey {
        switch self {
        case .overview: "Overview"
        case .quota: "Limits"
        }
    }
}

extension LiveActivityLayout.Source.Window {
    var title: LocalizedStringKey {
        switch self {
        case .primary: "Primary quota"
        case .secondary: "Secondary quota"
        case .session: "Session"
        case .daily: "Daily"
        case .weekly: "Weekly"
        case .billing: "Billing"
        }
    }
}

extension LiveActivityLayout.Source.Value {
    var title: LocalizedStringKey {
        switch self {
        case .remaining: "Remaining"
        case .used: "Used"
        }
    }
}

extension LiveActivityLayout.Source.Period {
    var title: LocalizedStringKey {
        switch self {
        case .today: "Today"
        case .month: "This month"
        }
    }
}

extension LiveActivityLayout.Source.Scope {
    var title: LocalizedStringKey {
        switch self {
        case .all: "All tools"
        case .recent: "Most recently used tool"
        }
    }
}
