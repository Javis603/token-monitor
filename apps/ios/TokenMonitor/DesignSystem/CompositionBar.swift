import SwiftUI

/// Proportional ribbon for token components or tools.
struct CompositionBar: View {
    struct Segment {
        let value: Double
        let color: Color
    }

    let segments: [Segment]
    var height: Double
    private let gap = 1.0

    init(segments: [Segment], height: Double) {
        self.segments = segments
        self.height = height
    }

    init(values: [String: Double], height: Double) {
        segments = BreakdownEntry.ranked(values).map { Segment(value: $0.value, color: ClientPresentation.color(for: $0.id)) }
        self.height = height
    }

    var body: some View {
        let total = segments.reduce(0) { $0 + $1.value }
        Canvas { context, size in
            guard total > 0 else { return }
            var x = 0.0
            for (index, segment) in segments.enumerated() {
                let width = size.width * segment.value / total
                // A sliver keeps its color but gives up its gap.
                let drawn = max(0.5, index == segments.count - 1 || width <= gap * 2 ? width : width - gap)
                context.fill(Path(CGRect(x: x, y: 0, width: drawn, height: size.height)), with: .color(segment.color))
                x += width
            }
        }
        .frame(height: height)
        .clipShape(.capsule)
        .accessibilityHidden(true)
    }
}
