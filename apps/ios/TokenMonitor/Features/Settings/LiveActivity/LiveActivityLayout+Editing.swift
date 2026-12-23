import Foundation

/// Which data-source rows an appearance uses.
nonisolated struct LiveActivitySourceNeeds {
    var quota = false
    var provider = false
    var usage = false
    var period = false

    var any: Bool { quota || provider || usage || period }
}

/// Addresses a layout by what the customizer has on stage.
nonisolated extension LiveActivityLayout {
    subscript(slot: LiveActivitySlot) -> Slot {
        get { slot == .leading ? compactLeading : compactTrailing }
        set {
            if slot == .leading { compactLeading = newValue } else { compactTrailing = newValue }
        }
    }

    subscript(sourceFor surface: LiveActivitySurface, slot: LiveActivitySlot) -> Source {
        get {
            switch surface {
            case .compact: self[slot].source
            case .minimal: minimalSource
            case .expanded: expandedSource
            case .lockScreen: lockScreenSource
            }
        }
        set {
            switch surface {
            case .compact: self[slot].source = newValue
            case .minimal: minimalSource = newValue
            case .expanded: expandedSource = newValue
            case .lockScreen: lockScreenSource = newValue
            }
        }
    }

    func sourceNeeds(for surface: LiveActivitySurface, slot: LiveActivitySlot) -> LiveActivitySourceNeeds {
        switch surface {
        case .compact:
            switch self[slot].style {
            case .ring, .percent, .percentReset, .reset: return LiveActivitySourceNeeds(quota: true)
            case .providerIcon: return LiveActivitySourceNeeds(provider: true)
            case .tokens, .cost: return LiveActivitySourceNeeds(usage: true, period: true)
            case .speed: return LiveActivitySourceNeeds(period: true)
            case .appIcon, .agents, .agentIcons, .activity, .none: return LiveActivitySourceNeeds()
            }
        case .minimal:
            return minimal == .providerIcon ? LiveActivitySourceNeeds(provider: true) : LiveActivitySourceNeeds(quota: true)
        case .expanded:
            switch expanded {
            case .quota: return LiveActivitySourceNeeds(quota: true)
            case .usage: return LiveActivitySourceNeeds(quota: true, usage: true, period: true)
            case .providers: return LiveActivitySourceNeeds()
            }
        case .lockScreen:
            switch lockScreen {
            case .overview: return LiveActivitySourceNeeds(quota: true, usage: true, period: true)
            case .quota: return LiveActivitySourceNeeds(quota: true)
            }
        }
    }
}
