import SwiftUI

/// What the period control offers. Each scope holds up to two ways to measure
/// it, so seven periods never compete for one row of buttons.
nonisolated enum UsagePeriodScope: String, CaseIterable, Identifiable, Sendable {
    case day, week, month, total

    var id: Self { self }

    /// The first is what a fresh install selects.
    var variants: [UsagePeriodKey] {
        switch self {
        case .day: [.today, .yesterday]
        case .week: [.week, .last7]
        case .month: [.month, .last30]
        case .total: [.allTime]
        }
    }
}

extension UsagePeriodKey {
    nonisolated var scope: UsagePeriodScope {
        switch self {
        case .today, .yesterday: .day
        case .week, .last7: .week
        case .month, .last30: .month
        case .allTime: .total
        }
    }
}
