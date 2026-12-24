import SwiftUI

/// Live state and how full the context window is; the cache lease takes the
/// gauge's place once the context is no longer live.
struct SessionStatusLabel: View {
    let state: SessionActivityState
    let session: SessionUsage?
    let now: Date
    @ScaledMetric(relativeTo: .caption2) private var gaugeWidth = 18.0

    var body: some View {
        HStack(spacing: 6) {
            if let used = session?.contextUsedPercent(at: now) {
                HStack(spacing: 4) {
                    UsageMeter(value: used, maximum: 100, color: Self.tone(used: used), height: 3)
                        .frame(width: gaugeWidth)
                    Text(MetricFormatter.percent(used)).foregroundStyle(Self.tone(used: used))
                }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("Context used")
                .accessibilityValue(MetricFormatter.percent(used))
            } else if let minutes = session?.cacheMinutesRemaining(at: now) {
                Text(verbatim: "Cache \(minutes)m").foregroundStyle(.secondary)
            }
            switch state {
            case .running: badge("Running", color: DesignTokens.running)
            case .waiting: badge("Waiting", color: DesignTokens.warning)
            case .ended, .idle: EmptyView()
            }
        }
    }

    private func badge(_ title: LocalizedStringKey, color: Color) -> some View {
        HStack(spacing: 4) {
            Circle().fill(color).frame(width: 5, height: 5)
            Text(title).foregroundStyle(.secondary)
        }
    }

    static func tone(used: Double) -> Color {
        used >= 90 ? DesignTokens.contextLow : used >= 70 ? DesignTokens.contextCaution : .secondary
    }
}
