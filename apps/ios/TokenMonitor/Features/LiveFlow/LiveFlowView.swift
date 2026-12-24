import SwiftUI

/// Devices, projects and sessions as linked cards, with light running along
/// every link that is working now.
struct LiveFlowView: View {
    @Environment(\.self) private var environment
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.scenePhase) private var scenePhase
    @ScaledMetric(relativeTo: .caption) private var cardHeight = 66.0
    @State private var width = 0.0
    @State private var isVisible = false
    let graph: LiveFlowGraph
    /// Output speed per device, for those generating now.
    let speeds: [String: Double]

    var body: some View {
        let metrics = FlowMetrics(width: width, cardHeight: cardHeight, rows: [graph.devices.count, graph.hubs.count, graph.sessions.count])
        VStack(spacing: 8) {
            captions(metrics)
            ZStack(alignment: .topLeading) {
                if width > 0 {
                    let scene = FlowScene(graph: graph, metrics: metrics, environment: environment)
                    Canvas { context, _ in scene.drawRails(in: &context) }
                    cards(metrics)
                    Canvas { context, _ in scene.drawPorts(in: &context) }.allowsHitTesting(false)
                    if graph.hasLiveLink, !reduceMotion {
                        light(scene)
                    }
                }
            }
            .frame(maxWidth: .infinity)
            .frame(height: metrics.height)
        }
        .onGeometryChange(for: Double.self) { $0.size.width } action: { width = $0 }
        .onScrollVisibilityChange(threshold: 0.05) { isVisible = $0 }
    }

    private func light(_ scene: FlowScene) -> some View {
        TimelineView(.animation(minimumInterval: 1 / 60, paused: !isVisible || scenePhase != .active)) { timeline in
            Canvas { context, _ in
                context.blendMode = colorScheme == .dark ? .plusLighter : .normal
                scene.drawLight(in: &context, at: timeline.date.timeIntervalSinceReferenceDate, dark: colorScheme == .dark)
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    private func captions(_ metrics: FlowMetrics) -> some View {
        HStack(spacing: metrics.gutter) {
            caption("Devices", graph.totals.devices).frame(width: metrics.columnWidth(0))
            caption(graph.groupsByTool ? "Tools" : "Projects", graph.totals.hubs).frame(width: metrics.columnWidth(1))
            caption("Sessions", graph.totals.sessions).frame(width: metrics.columnWidth(2))
        }
    }

    private func caption(_ title: LocalizedStringKey, _ count: Int) -> some View {
        HStack(spacing: 4) {
            Text(title)
            Spacer(minLength: 0)
            Text(verbatim: "\(count)").monospacedDigit()
        }
        .font(.caption2.weight(.semibold))
        .textCase(.uppercase)
        .foregroundStyle(.secondary)
        .lineLimit(1)
        .minimumScaleFactor(0.8)
        .padding(.horizontal, 3)
        .accessibilityElement(children: .combine)
    }

    // MARK: - Cards

    @ViewBuilder private func cards(_ metrics: FlowMetrics) -> some View {
        let devices = metrics.frames(graph.devices.map(\.id), column: 0)
        ForEach(graph.devices) { device in
            FlowCard(route: .devices, value: device.tokens, title: device.name, frame: devices[device.id], isActive: device.active > 0) {
                DeviceMark(platform: device.platform)
            } footer: {
                if let speed = speeds[device.id], speed > 0 {
                    Text(verbatim: "\(MetricFormatter.tokens(speed.rounded())) tok/s")
                } else if device.active > 0 {
                    Text("\(device.active) running")
                }
            }
            .opacity(device.isStale ? 0.55 : 1)
        }
        let hubs = metrics.frames(graph.hubs.map(\.id), column: 1)
        ForEach(graph.hubs) { hub in
            FlowCard(route: route(hub), value: hub.tokens, title: hub.title, frame: hubs[hub.id], isActive: hub.active > 0) {
                switch hub.kind {
                case .project: Image(systemName: "folder").resizable().scaledToFit()
                case let .tool(client): BrandMark(asset: ClientPresentation.assetName(for: client))
                }
            } footer: {
                CompositionBar(values: hub.clients, height: 3)
            }
        }
        let sessions = metrics.frames(graph.sessions.map(\.id), column: 2)
        ForEach(graph.sessions) { session in
            FlowCard(route: .session(id: session.id, period: .today), value: session.tokens, title: session.title, frame: sessions[session.id],
                     isActive: session.isActive, titleLines: 2) {
                BrandMark(asset: ClientPresentation.assetName(for: session.client))
            } footer: {
                EmptyView()
            }
        }
    }

    private func route(_ hub: LiveFlowGraph.Hub) -> AppRoute {
        switch hub.kind {
        case let .project(key): key.map { .project($0, period: .today) } ?? .projects
        case .tool: .tools
        }
    }
}

/// One card of the graph: what it is and how much it used, then its name.
private struct FlowCard<Mark: View, Footer: View>: View {
    @ScaledMetric(relativeTo: .caption) private var markSize = 13.0
    let route: AppRoute
    let value: Double?
    let title: String
    let frame: CGRect?
    let isActive: Bool
    var titleLines = 1
    @ViewBuilder let mark: Mark
    @ViewBuilder let footer: Footer

    var body: some View {
        if let frame {
            NavigationLink(value: route) {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 5) {
                        mark.frame(width: markSize, height: markSize)
                        Spacer(minLength: 0)
                        Text(verbatim: value.map(MetricFormatter.tokens) ?? "—")
                            .font(.caption2.weight(.medium))
                            .monospacedDigit()
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .contentTransition(.numericText())
                    }
                    Text(verbatim: title)
                        .font(.caption.weight(.semibold))
                        .lineLimit(titleLines)
                        .minimumScaleFactor(titleLines == 1 ? 0.85 : 1)
                        .multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)
                    footer
                        .font(.caption2)
                        .monospacedDigit()
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                .padding(.horizontal, 9)
                .frame(width: frame.width, height: frame.height, alignment: .leading)
                .background(DesignTokens.surface, in: .rect(cornerRadius: FlowMetrics.radius))
                .overlay {
                    RoundedRectangle(cornerRadius: FlowMetrics.radius)
                        .strokeBorder(isActive ? Color.primary.opacity(0.22) : DesignTokens.hairline, lineWidth: isActive ? 1 : 0.75)
                }
                .contentShape(.rect(cornerRadius: FlowMetrics.radius))
            }
            .buttonStyle(.plain)
            .position(x: frame.midX, y: frame.midY)
            .accessibilityElement(children: .combine)
        }
    }
}
