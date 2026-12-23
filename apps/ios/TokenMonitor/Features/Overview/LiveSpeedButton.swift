import SwiftUI

/// Current output speed in the toolbar; tapping it splits the rate by model.
struct LiveSpeedButton: View {
    @Environment(TokenMonitorStore.self) private var store
    @State private var showsModels = false

    var body: some View {
        TimelineView(.periodic(from: .now, by: 2)) { timeline in
            let reading = store.liveOutputRate(at: timeline.date)
            Button { showsModels = true } label: {
                HStack(spacing: 4) {
                    Image(systemName: "bolt.fill").imageScale(.small)
                    Text(verbatim: "\(Self.text(for: reading)) tok/s")
                        .monospacedDigit()
                        .contentTransition(.numericText())
                }
                .font(.footnote.weight(.semibold))
                .foregroundStyle(reading?.isIdle == false ? Color.primary : Color.secondary)
                .fixedSize()
            }
            .accessibilityLabel("Live speed")
            .accessibilityValue(Text(verbatim: "\(Self.text(for: reading)) tok/s"))
            .accessibilityHint("Show live speed by model")
        }
        .popover(isPresented: $showsModels) {
            ModelLiveRatesView()
                .padding(16)
                .frame(idealWidth: 300, maxWidth: 340)
                .presentationCompactAdaptation(.popover)
        }
    }

    private static func text(for reading: LiveTokenRateTracker.Reading?) -> String {
        guard let rate = reading?.tokensPerSecond else { return "—" }
        if rate > 0 && rate < 0.1 { return "<0.1" }
        if rate > 0 && rate < 1 { return rate.formatted(.number.precision(.fractionLength(1))) }
        let rounded = rate.rounded()
        return rounded < 10_000 ? MetricFormatter.exactTokens(rounded) : MetricFormatter.tokens(rounded)
    }
}
