import SwiftUI

/// The places iOS shows a Live Activity.
nonisolated enum LiveActivitySurface: Int, CaseIterable, Identifiable {
    case compact, minimal, expanded, lockScreen

    var id: Int { rawValue }

    init?(sampleName: String) {
        switch sampleName {
        case "compact": self = .compact
        case "minimal": self = .minimal
        case "expanded": self = .expanded
        case "lock": self = .lockScreen
        default: return nil
        }
    }

    var title: LocalizedStringKey {
        switch self {
        case .compact: "Compact"
        case .minimal: "With other activities"
        case .expanded: "Expanded"
        case .lockScreen: "Lock Screen"
        }
    }

    var systemImage: String {
        switch self {
        case .compact: "capsule"
        case .minimal: "circle.circle"
        case .expanded: "rectangle.topthird.inset.filled"
        case .lockScreen: "lock.rectangle"
        }
    }
}

/// Either side of the compact island.
nonisolated enum LiveActivitySlot {
    case leading, trailing
}
