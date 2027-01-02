import SwiftUI

struct ActivityLockScreenView: View {
    let context: ActivityContext
    @Environment(\.dynamicTypeSize) private var typeSize

    /// ActivityKit can crop the entire surface beyond 160 pt. Keep the
    /// preferred text size and make room by showing fewer conversations.
    private var rowLimit: Int {
        if typeSize >= .accessibility3 { return 1 }
        if typeSize.isAccessibilitySize { return 2 }
        if typeSize >= .xxxLarge { return 3 }
        return typeSize > .large ? 4 : 5
    }

    var body: some View {
        VStack(spacing: 7) {
            if !context.isStale, context.agents.incomplete != true, context.agents.count > 0 {
                HStack {
                    ActivityMark(providerID: nil, size: 16)
                    Spacer(minLength: 4)
                    Text("\(context.agents.count) active sessions")
                        .font(.footnote.weight(.semibold))
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    Color.clear.frame(width: 16, height: 1)
                }
            }
            ActivitySessionRows(context: context, limit: rowLimit)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }
}
