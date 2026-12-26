import SwiftUI

/// Desktop quota windows read across a row; accessibility text gets the full width.
struct LimitWindowGrid: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    let provider: LimitProvider
    let windows: [LimitWindow]
    let now: Date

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
                            let layout = dynamicTypeSize.isAccessibilitySize
                                ? AnyLayout(VStackLayout(alignment: .leading, spacing: 16))
                                : AnyLayout(HStackLayout(alignment: .top, spacing: 16))
                            layout {
                                ForEach(row) { window in
                                    LimitWindowRow(provider: provider, window: window, now: now)
                                        .frame(maxWidth: .infinity, alignment: .topLeading)
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
