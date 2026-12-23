import SwiftUI

/// What is left of a quota window. The tick marks what an even pace would have
/// left by now, so a bar that falls short of it is being used fast.
struct LimitMeter: View {
    let provider: LimitProvider
    let window: LimitWindow
    let now: Date
    var height = 6.0

    var body: some View {
        if let remaining = provider.meterPercent(for: window) {
            UsageMeter(value: remaining, maximum: 100, color: ProviderPresentation.color(for: provider.provider), height: height)
                .overlay {
                    if let pace = window.paceRemainingPercent(now: now), remaining < 100 {
                        ZStack {
                            // A gap on either side keeps the tick legible on any fill.
                            PaceTick(fraction: pace / 100, width: 5).fill(DesignTokens.surface)
                            PaceTick(fraction: pace / 100, width: 2).fill(.secondary)
                        }
                        .padding(.vertical, -1.5)
                    }
                }
        }
    }

    /// A quota that is running out says so; red is kept for one that has.
    static func tone(provider: LimitProvider, window: LimitWindow) -> Color {
        guard !window.isCredits, let remaining = provider.meterPercent(for: window) else { return .primary }
        return remaining <= 0 ? DesignTokens.critical : remaining <= 15 ? DesignTokens.warning : .primary
    }
}

private nonisolated struct PaceTick: Shape {
    let fraction: Double
    let width: Double

    func path(in rect: CGRect) -> Path {
        let x = rect.minX + rect.width * fraction - width / 2
        return Path(roundedRect: CGRect(x: x, y: rect.minY, width: width, height: rect.height), cornerRadius: width / 2)
    }
}
