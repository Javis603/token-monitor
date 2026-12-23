import SwiftUI

/// Blocks of the Overview page, in their default order.
enum OverviewSection: String, CaseIterable, Identifiable {
    case summary
    case limits
    case sessions
    case tools
    case models
    case devices

    var id: String { rawValue }

    var title: LocalizedStringKey {
        switch self {
        case .summary: "Usage summary"
        case .limits: "AI Limits"
        case .sessions: "Sessions"
        case .tools: "Tools"
        case .models: "Models"
        case .devices: "Devices"
        }
    }

    var symbol: String {
        switch self {
        case .summary: "sum"
        case .limits: "gauge.with.needle"
        case .sessions: "bubble.left.and.bubble.right"
        case .tools: "square.grid.2x2"
        case .models: "cpu"
        case .devices: "desktopcomputer"
        }
    }

    static func ordered(by savedOrder: [String]) -> [Self] {
        var seen: Set<Self> = []
        return (savedOrder.compactMap(Self.init(rawValue:)) + allCases)
            .filter { seen.insert($0).inserted }
    }
}
