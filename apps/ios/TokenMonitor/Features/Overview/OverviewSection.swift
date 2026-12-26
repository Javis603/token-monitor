import SwiftUI

/// Blocks of the Overview page, in their default order.
enum OverviewSection: String, CaseIterable, Identifiable {
    case summary
    case limits
    case sessions
    case tools
    case models
    case devices
    case trend

    var id: String { rawValue }

    var title: LocalizedStringKey {
        switch self {
        case .summary: "Usage summary"
        case .limits: "AI Limits"
        case .sessions: "Sessions"
        case .tools: "Tools"
        case .models: "Models"
        case .devices: "Devices"
        case .trend: "Trend"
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
        case .trend: "chart.bar.xaxis"
        }
    }

    /// A block missing from a saved order, such as one added since, takes its
    /// default place after the block before it.
    static func ordered(by savedOrder: [String]) -> [Self] {
        var seen: Set<Self> = []
        var order = savedOrder.compactMap(Self.init(rawValue:)).filter { seen.insert($0).inserted }
        for (index, section) in allCases.enumerated() where !order.contains(section) {
            let previous = index > 0 ? order.firstIndex(of: allCases[index - 1]) : nil
            order.insert(section, at: previous.map { $0 + 1 } ?? 0)
        }
        return order
    }
}

extension AppPreferences {
    var visibleOverviewSections: [OverviewSection] {
        OverviewSection.ordered(by: overviewSectionOrder).filter { !hiddenOverviewSections.contains($0.id) }
    }
}
