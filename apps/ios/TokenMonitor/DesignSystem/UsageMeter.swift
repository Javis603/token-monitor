import SwiftUI

/// A proportional bar. Drawn as one shape so long lists stay cheap to lay out.
struct UsageMeter: View {
    let value: Double?
    let maximum: Double
    let color: Color
    var height = 4.0

    var body: some View {
        if let fraction = UsageRowPresentation.fraction(value, maximum: maximum) {
            MeterBar(fraction: fraction)
                .fill(color)
                .background(color.opacity(0.16), in: .capsule)
                .frame(height: height)
                .accessibilityHidden(true)
        }
    }
}

private nonisolated struct MeterBar: Shape {
    var fraction: Double

    var animatableData: Double {
        get { fraction }
        set { fraction = newValue }
    }

    func path(in rect: CGRect) -> Path {
        guard fraction > 0 else { return Path() }
        // Never narrower than its own round caps.
        let width = min(rect.width, max(rect.height, rect.width * fraction))
        return Capsule().path(in: CGRect(x: rect.minX, y: rect.minY, width: width, height: rect.height))
    }
}
