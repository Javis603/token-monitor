import SwiftUI

/// Output speed beside the total it feeds. It dims once output stops and goes
/// away when the reading is too old to mean anything. Tapping splits the rate by model.
struct LiveSpeedLabel: View {
    @Environment(TokenMonitorStore.self) private var store
    @State private var showsModels = false

    var showsTrend = false

    var body: some View {
        TimelineView(.periodic(from: .now, by: 2)) { timeline in
            let reading = store.liveOutputRate(at: timeline.date)
            if let reading, reading.tokensPerSecond > 0 {
                Button { showsModels = true } label: {
                    VStack(alignment: .trailing, spacing: 5) {
                        HStack(alignment: .firstTextBaseline, spacing: 4) {
                            if showsTrend {
                                Text(verbatim: Self.text(for: reading.tokensPerSecond))
                                    .font(.title2.weight(.semibold))
                                Text(verbatim: "tok/s").font(.caption)
                                Image(systemName: "chevron.forward").font(.caption2).foregroundStyle(.secondary)
                            } else {
                                Image(systemName: "bolt.fill").imageScale(.small)
                                Text(verbatim: "\(Self.text(for: reading.tokensPerSecond)) tok/s")
                            }
                        }
                        .font(.subheadline.weight(.semibold))
                        .monospacedDigit()
                        .contentTransition(.numericText())
                        if showsTrend {
                            RateSparkline(points: store.liveRateHistory, now: timeline.date)
                                .frame(width: 92, height: 21)
                                .opacity(reading.isIdle ? 0.5 : 1)
                                .accessibilityHidden(true)
                        }
                    }
                    .foregroundStyle(reading.isIdle ? .secondary : .primary)
                    .fixedSize(horizontal: !showsTrend, vertical: true)
                    .contentShape(.rect.inset(by: showsTrend ? -4 : -12))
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

private struct RateSparkline: View {
    let points: [LiveTokenRateTracker.Point]
    let now: Date

    var body: some View {
        Canvas { context, size in
            let samples = points.filter { now.timeIntervalSince($0.at) < LiveTokenRateTracker.historyInterval }
            guard let first = samples.first, let last = samples.last, samples.count > 1,
                  let peak = samples.map(\.rate).max(), peak > 0 else { return }
            let span = last.at.timeIntervalSince(first.at)
            var path = Path()
            var previous: Date?
            for sample in samples {
                let point = CGPoint(x: sample.at.timeIntervalSince(first.at) / span * (size.width - 5),
                                    y: 2 + (1 - sample.rate / peak) * (size.height - 4))
                if let previous, sample.at.timeIntervalSince(previous) < LiveTokenRateTracker.activeInterval {
                    path.addLine(to: point)
                } else {
                    path.move(to: point)
                }
                previous = sample.at
            }
            context.stroke(path, with: .color(.primary), style: StrokeStyle(lineWidth: 1.6, lineCap: .round, lineJoin: .round))
            if let end = path.currentPoint {
                let dot = CGRect(x: end.x - 2.5, y: end.y - 2.5, width: 5, height: 5)
                context.fill(Path(ellipseIn: dot), with: .color(.primary))
                context.opacity = 0.2
                context.fill(Path(ellipseIn: dot.insetBy(dx: -2.5, dy: -2.5)), with: .color(.primary))
            }
        }
    }
}
