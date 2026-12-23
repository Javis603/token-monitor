import SwiftUI

/// Output speed beside the total it feeds. It dims once output stops and goes
/// away when the reading is too old to mean anything. Tapping splits the rate by model.
struct LiveSpeedLabel: View {
    @Environment(TokenMonitorStore.self) private var store
    @State private var showsModels = false

    var body: some View {
        TimelineView(.periodic(from: .now, by: 2)) { timeline in
            let reading = store.liveOutputRate(at: timeline.date)
            if let reading, reading.tokensPerSecond > 0 {
                Button { showsModels = true } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "bolt.fill").imageScale(.small).foregroundStyle(reading.isIdle ? Color.secondary : DesignTokens.running)
                        Text(verbatim: "\(Self.text(for: reading.tokensPerSecond)) tok/s")
                            .monospacedDigit()
                            .contentTransition(.numericText())
                    }
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(reading.isIdle ? .secondary : .primary)
                    .fixedSize()
                    .contentShape(.rect.inset(by: -12))
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Live speed")
                .accessibilityValue(Text(verbatim: "\(Self.text(for: reading.tokensPerSecond)) tok/s"))
                .accessibilityHint("Show live speed by model")
                .transition(.opacity)
            }
        }
        .popover(isPresented: $showsModels) {
            ModelLiveRatesView()
                .padding(16)
                .frame(idealWidth: 300, maxWidth: 340)
                .presentationCompactAdaptation(.popover)
        }
    }

    private static func text(for rate: Double) -> String {
        if rate < 0.1 { return "<0.1" }
        if rate < 1 { return rate.formatted(.number.precision(.fractionLength(1))) }
        let rounded = rate.rounded()
        return rounded < 10_000 ? MetricFormatter.exactTokens(rounded) : MetricFormatter.tokens(rounded)
    }
}
