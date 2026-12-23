import SwiftUI

/// Overview preview: the first `homeLimitCount` provider groups in the user's
/// limits order, with the same account content as the Limits screen.
struct LimitPreviewSection: View {
    let groups: [LimitProviderGroup]
    let showAll: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: DesignTokens.headerToCardSpacing) {
            SectionHeader("AI Limits") {
                Button(action: showAll) {
                    Label("All", systemImage: "chevron.right")
                        .labelStyle(ReversedTitleIcon())
                }
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(.secondary)
                .frame(minWidth: DesignTokens.controlHeight, minHeight: DesignTokens.controlHeight)
                .contentShape(.rect)
            }

            SurfaceCard {
                if groups.isEmpty {
                    Label("No visible limits", systemImage: "gauge.open.with.lines.needle.33percent")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                } else {
                    VStack(alignment: .leading, spacing: 14) {
                        ForEach(Array(groups.enumerated()), id: \.element.id) { index, group in
                            if index > 0 {
                                Divider()
                            }
                            ProviderLimitCard(providers: group.accounts)
                        }
                    }
                }
            }
        }
    }
}

/// Trailing chevron after the title, for header accessories like "All ›".
struct ReversedTitleIcon: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 3) {
            configuration.title
            configuration.icon
                .font(.caption.weight(.semibold))
        }
    }
}
