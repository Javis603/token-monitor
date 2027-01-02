import SwiftUI

/// The places iOS shows a Live Activity.
nonisolated enum LiveActivitySurface: Int, CaseIterable, Identifiable {
    case compact, minimal, expanded, lockScreen

    var id: Int { rawValue }

    var title: LocalizedStringKey {
        switch self {
        case .compact: "Compact"
        case .minimal: "With other activities"
        case .expanded: "Expanded"
        case .lockScreen: "Lock Screen"
        }
    }
}
