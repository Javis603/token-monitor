import SwiftUI

/// Overview keeps the compact label. Insights also shows the running count and plot.
struct LiveSpeedLabel: View {
    @Environment(TokenMonitorStore.self) private var store
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var showsModels = false
    var running: Int?

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { _ in
            // A Hub frame can arrive after the timeline's scheduled date.
            // Read the clock once here so a fresh sample never looks future-dated.
            let now = Date.now
            let reading = store.liveOutputRate(at: now)
            let live = reading?.isIdle == false
            let value = reading.map { Self.text(for: $0.tokensPerSecond) } ?? "—"
            let alignment: HorizontalAlignment = typeSize > .xLarge ? .leading : .trailing
            VStack(alignment: alignment, spacing: 5) {
                if let running {
                    if running > 0 {
                        RunningLabel(count: running)
                    } else {
                        Text(reading == nil ? "Waiting" : live ? "Live speed" : "Idle")
                            .foregroundStyle(.secondary).font(.caption)
                    }
                }
                Button { showsModels = true } label: {
                    VStack(alignment: alignment, spacing: 5) {
                        HStack(alignment: .firstTextBaseline, spacing: 4) {
                            if running != nil {
                                Text(verbatim: value).font(.title2.weight(.semibold))
                                Text(verbatim: "tok/s").font(.caption)
                                Image(systemName: "chevron.forward").font(.caption2).foregroundStyle(.secondary)
                            } else {
                                Image(systemName: "bolt.fill").imageScale(.small)
                                Text(verbatim: "\(value) tok/s")
                            }
                        }
                        .font(.subheadline.weight(.semibold))
                        .monospacedDigit()
                        .contentTransition(.numericText())
                        .animation(reduceMotion ? nil : .easeInOut(duration: 0.3), value: value)
                        if running != nil {
                            RateSparkline(plot: RatePlot(history: store.liveRateHistory, now: now), live: live)
                                .frame(width: 96, height: 27)
                                .accessibilityHidden(true)
                        }
                    }
                    .foregroundStyle(live ? .primary : .secondary)
                    .fixedSize(horizontal: running == nil, vertical: true)
                    .contentShape(.rect.inset(by: running == nil ? -12 : -4))
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Live speed")
                .accessibilityValue(reading == nil ? Text("No data") : Text(verbatim: "\(value) tok/s"))
                .accessibilityHint("Show live speed by model")
            }
        }
        .popover(isPresented: $showsModels) {
            ModelLiveRatesView()
                .padding(16)
                .frame(idealWidth: 300, maxWidth: 340)
                .presentationCompactAdaptation(.popover)
        }
    }

    static func text(for rate: Double) -> String {
        if rate == 0 { return "0" }
        if rate < 0.1 { return "<0.1" }
        if rate < 1 { return rate.formatted(.number.precision(.fractionLength(1))) }
        let rounded = rate.rounded()
        return rounded < 10_000 ? MetricFormatter.exactTokens(rounded) : MetricFormatter.tokens(rounded)
    }
}

struct RunningLabel: View {
    let count: Int

    var body: some View {
        HStack(spacing: 5) {
            Circle().fill(DesignTokens.running).frame(width: 6, height: 6)
            Text("\(count) running").foregroundStyle(.secondary).font(.caption)
        }
    }
}
