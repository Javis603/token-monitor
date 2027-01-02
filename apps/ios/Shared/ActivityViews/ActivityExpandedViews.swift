import SwiftUI

struct ActivityExpandedLeading: View {
    let context: ActivityContext

    var body: some View {
        HStack(spacing: 6) {
            ActivityMark(providerID: nil)
            if context.agents.incomplete != true {
                Text(verbatim: context.agents.count.formatted())
                    .monospacedDigit()
                    .accessibilityLabel(Text("\(context.agents.count) active sessions"))
            }
        }
        .font(.subheadline.weight(.semibold))
        .padding(.leading, 6)
    }
}

struct ActivityExpandedTrailing: View {
    let context: ActivityContext

    var body: some View {
        ActivityWorkStatus(agents: context.agents, updatedAt: context.state.updatedAt, isStale: context.isStale)
            .padding(.trailing, 6)
    }
}

struct ActivityExpandedBottom: View {
    let context: ActivityContext
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        ActivitySessionRows(context: context, limit: typeSize >= .accessibility3 ? 1 : typeSize.isAccessibilitySize ? 2 : 3)
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
    }
}

struct ActivityExpandedPreview: View {
    let context: ActivityContext

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                ActivityExpandedLeading(context: context)
                Spacer(minLength: 120)
                ActivityExpandedTrailing(context: context)
            }
            .frame(height: 30)
            ActivityExpandedBottom(context: context)
        }
        .padding(.horizontal, 14)
        .padding(.top, 10)
        .padding(.bottom, 16)
    }
}
