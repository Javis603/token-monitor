import SwiftUI

/// Desktop quota windows read across a row; accessibility text gets the full width.
struct LimitWindowGrid: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    let provider: LimitProvider
    let windows: [LimitWindow]

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            ForEach(LimitWindowSection.make(provider: provider, windows: windows)) { section in
                VStack(alignment: .leading, spacing: 8) {
                    if let title = section.title {
                        Text(title)
                            .font(.subheadline.weight(.medium))
                            .accessibilityAddTraits(.isHeader)
                    }
                    VStack(alignment: .leading, spacing: 16) {
                        ForEach(Array(section.rows.enumerated()), id: \.offset) { _, row in
                            if dynamicTypeSize.isAccessibilitySize {
                                VStack(alignment: .leading, spacing: 16) {
                                    ForEach(row) { window in
                                        LimitWindowRow(provider: provider, window: window)
                                    }
                                }
                            } else {
                                // Fit the pair together, keeping both meters on one baseline.
                                ViewThatFits(in: .horizontal) {
                                    windowPair(row, stacksHeadline: false)
                                    windowPair(row, stacksHeadline: true)
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    private func windowPair(_ row: [LimitWindow], stacksHeadline: Bool) -> some View {
        HStack(alignment: .top, spacing: 12) {
            ForEach(row) { window in
                LimitWindowRow(provider: provider, window: window, stacksHeadline: stacksHeadline)
                    .frame(maxWidth: .infinity, alignment: .topLeading)
            }
        }
    }
}
