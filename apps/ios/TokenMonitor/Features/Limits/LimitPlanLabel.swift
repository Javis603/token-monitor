import SwiftUI

/// An account's plan, or what is wrong with it.
struct LimitPlanLabel: View {
    let provider: LimitProvider

    var body: some View {
        Group {
            switch provider.planCell {
            case let .plan(plan): Text(plan)
            case let .status(key): Text(LocalizedStringKey(key))
            case nil: EmptyView()
            }
        }
        .foregroundStyle(.secondary)
    }
}
