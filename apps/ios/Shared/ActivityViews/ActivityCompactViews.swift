import SwiftUI

/// One compact slot. Content hugs its intrinsic size — no fixed frames — so
/// the island is only as wide as what the user chose to show.
struct ActivityCompactItemView: View {
    let context: ActivityContext
    let slot: LiveActivityLayout.Slot

    var body: some View {
        content
            .font(.system(size: 14, weight: .semibold).monospacedDigit())
            .lineLimit(1)
            .minimumScaleFactor(0.8)
            .opacity(context.sourceIsStale([.tokens, .cost, .speed, .agents, .agentIcons, .activity, .none, .appIcon].contains(slot.style)
                ? nil : slot.source) ? 0.5 : 1)
    }

    @ViewBuilder
    private var content: some View {
        let source = slot.source
        let reading = context.reading(source)
        switch slot.style {
        case .ring:
            ActivityRing(
                fraction: context.fraction(reading),
                tint: ActivityPalette.quotaTint(reading?.quota.providerID),
                providerID: reading?.quota.providerID,
                diameter: 22,
                markScale: 0.5
            )
            .accessibilityLabel(Text("AI limit"))
            .accessibilityValue(context.valueText(reading?.window, source.value))
        case .providerIcon:
            ActivityMark(providerID: context.providerID(for: source) ?? reading?.quota.providerID, size: 16)
        case .appIcon:
            ActivityMark(providerID: nil, size: 15)
        case .percent:
            if reading?.window.creditsAmount != nil {
                Text(verbatim: context.percentText(reading?.window, source.value))
            } else if let fraction = context.fraction(reading) {
                Text(Self.percentReading(fraction))
                    .contentTransition(.numericText())
                    .accessibilityLabel(Text(verbatim: context.valueText(reading?.window, source.value)))
            } else {
                Text(verbatim: "—")
            }
        case .percentReset:
            VStack(alignment: .leading, spacing: -1) {
                Text(verbatim: context.percentText(reading?.window, source.value))
                    .font(.system(size: 12, weight: .semibold).monospacedDigit())
                Text(verbatim: context.resetText(reading?.window) ?? "—")
                    .font(.system(size: 9.5, weight: .medium).monospacedDigit())
                    .foregroundStyle(.secondary)
            }
            .accessibilityElement(children: .combine)
        case .reset:
            Text(verbatim: context.resetText(reading?.window) ?? "—")
        case .tokens:
            Text(verbatim: context.compactTokensText(context.usage(source)))
                .contentTransition(.numericText())
        case .cost:
            Text(verbatim: context.costText(context.usage(source), compact: true))
        case .speed:
            HStack(alignment: .firstTextBaseline, spacing: 2) {
                Text(verbatim: context.speedText(source) ?? "—")
                Text(verbatim: "tps")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(.secondary)
            }
        case .agents:
            ActivityAgentsMark(agents: context.state.agents)
        case .agentIcons:
            ActivityAgentIcons(agents: context.state.agents)
        case .activity:
            ActivityWorkStatus(agents: context.state.agents, updatedAt: context.state.updatedAt,
                               isStale: context.sourceIsStale(nil))
        case .none:
            EmptyView()
        }
    }

    /// "99%" with a quieter sign.
    private static func percentReading(_ fraction: Double) -> AttributedString {
        var sign = AttributedString("%")
        sign.font = .system(size: 10, weight: .semibold)
        sign.foregroundColor = .white.opacity(0.7)
        return AttributedString("\(Int((fraction * 100).rounded()))") + sign
    }
}

/// macOS puts the distinct tool marks before the camera gap, never with the counters.
struct ActivityAgentIcons: View {
    let agents: ActivityState.Agents

    var body: some View {
        if agents.incomplete == true {
            ActivityUnknownWork()
        } else {
            icons
        }
    }

    private var icons: some View {
        let clients = Array(agents.clients.prefix(3))
        return ZStack(alignment: .leading) {
            ForEach(Array(clients.enumerated()), id: \.offset) { index, client in
                ActivityMark(providerID: client, size: 19)
                    .padding(1)
                    .background(.black, in: Circle())
                    .offset(x: CGFloat(index) * 12)
                    .zIndex(Double(clients.count - index))
            }
            if clients.isEmpty { ActivityMark(providerID: nil, size: 19) }
        }
        .frame(width: CGFloat(max(0, clients.count - 1)) * 12 + 21, height: 21)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: clients.map(ClientPresentation.displayName(for:)).joined(separator: ", ")))
    }
}

/// The most recent running client with a live dot, plus the count when more
/// than one session runs; a dimmed Σ while nothing runs.
struct ActivityAgentsMark: View {
    let agents: ActivityState.Agents

    var body: some View {
        if agents.incomplete == true {
            ActivityUnknownWork()
        } else if agents.running > 0 || (agents.waiting ?? 0) > 0 {
            HStack(spacing: 4) {
                ActivityMark(providerID: agents.clients.first, size: 16)
                if (agents.waiting ?? 0) > 0 {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.system(size: 9)).foregroundStyle(.orange)
                    Text(verbatim: String(agents.waiting ?? 0))
                }
                if agents.running > 0 {
                    Circle().fill(.green).frame(width: 5, height: 5)
                }
                if agents.running > 0 {
                    Text(verbatim: agents.running.formatted())
                }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text("\(agents.running) running, \(agents.waiting ?? 0) waiting"))
        } else {
            ActivityMark(providerID: nil, size: 15)
                .opacity(0.4)
                .accessibilityLabel(Text("No running sessions"))
        }
    }
}

struct ActivityMinimalView: View {
    let context: ActivityContext

    var body: some View {
        let source = context.layout.minimalSource
        let reading = context.reading(source)
        Group {
            switch context.layout.minimal {
            case .appIcon:
                ActivityMark(providerID: nil, size: 16)
            case .appRing, .ring:
                ActivityRing(
                    fraction: context.fraction(reading),
                    tint: context.layout.minimal == .appRing
                        ? .primary : ActivityPalette.quotaTint(reading?.quota.providerID),
                    providerID: context.layout.minimal == .appRing ? nil : reading?.quota.providerID,
                    diameter: 21
                )
            case .percent:
                Text(verbatim: context.fraction(reading).map { "\(Int(($0 * 100).rounded()))" } ?? "—")
                    .font(.system(size: 13, weight: .bold).monospacedDigit())
                    .minimumScaleFactor(0.7)
            case .providerIcon:
                ActivityMark(providerID: context.providerID(for: source) ?? reading?.quota.providerID, size: 16)
            }
        }
        .opacity(context.sourceIsStale(context.layout.minimal == .appIcon ? nil : source) ? 0.5 : 1)
        .accessibilityLabel(Text(context.layout.minimal == .appIcon ? "Usage" : "AI limit"))
        .accessibilityValue(Text(verbatim: context.layout.minimal == .appIcon
            ? context.compactTokensText(context.state.usage.today)
            : context.valueText(reading?.window, source.value)))
    }
}
