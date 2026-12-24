import SwiftUI

/// Resolved geometry and colors for one state of the graph. Built when the
/// data or size changes, so animation frames only draw.
struct FlowScene {
    struct Beam {
        let curve: FlowCurve
        let hop: Int
        let width: Double
        let isActive: Bool
        /// Leading tool at the front of the pulse, the rest towards its tail.
        let colors: [Color.Resolved]
    }

    struct Glow {
        let frame: CGRect
        let column: Int
        let color: Color.Resolved
    }

    struct Port {
        let point: CGPoint
        /// Nil for an idle port.
        let color: Color.Resolved?
        /// When in the cycle the light passes.
        let beat: Double
    }

    let beams: [Beam]
    let glows: [Glow]
    let ports: [Port]

    init(graph: LiveFlowGraph, metrics: FlowMetrics, environment: EnvironmentValues) {
        func color(_ client: String) -> Color.Resolved { ClientPresentation.color(for: client).resolve(in: environment) }
        let neutral = Color.primary.resolve(in: environment)
        let devices = metrics.frames(graph.devices.map(\.id), column: 0)
        let hubs = metrics.frames(graph.hubs.map(\.id), column: 1)
        let sessions = metrics.frames(graph.sessions.map(\.id), column: 2)

        func beams(_ links: [LiveFlowGraph.Link], _ from: [String: CGRect], _ to: [String: CGRect], hop: Int) -> [Beam] {
            links.compactMap { link in
                guard let source = from[link.from], let target = to[link.to] else { return nil }
                return Beam(curve: FlowCurve(from: CGPoint(x: source.maxX, y: source.midY), to: CGPoint(x: target.minX, y: target.midY)),
                            hop: hop, width: 1.15 + link.share * 0.85, isActive: link.isActive,
                            colors: link.clients.isEmpty ? [neutral] : link.clients.prefix(3).map(color))
            }
        }
        self.beams = beams(graph.deviceLinks, devices, hubs, hop: 0) + beams(graph.sessionLinks, hubs, sessions, hop: 1)

        let hubColors = Dictionary(graph.deviceLinks.filter(\.isActive).compactMap { link in link.clients.first.map { (link.to, color($0)) } }
            + graph.sessions.filter(\.isActive).compactMap { session in session.hub.map { ($0, color(session.client)) } },
            uniquingKeysWith: { first, _ in first })
        glows = graph.devices.compactMap { device in device.active > 0 ? devices[device.id].map { Glow(frame: $0, column: 0, color: neutral) } : nil }
            + graph.hubs.compactMap { hub in hub.active > 0 ? hubs[hub.id].map { Glow(frame: $0, column: 1, color: hubColors[hub.id] ?? neutral) } : nil }
            + graph.sessions.compactMap { session in session.isActive ? sessions[session.id].map { Glow(frame: $0, column: 2, color: color(session.client)) } : nil }

        let linkedDevices = Set(graph.deviceLinks.map(\.from)), entered = Set(graph.deviceLinks.map(\.to))
        let left = Set(graph.sessionLinks.map(\.from))
        ports = graph.devices.filter { linkedDevices.contains($0.id) }.compactMap { device in
            devices[device.id].map { Port(point: CGPoint(x: $0.maxX, y: $0.midY), color: device.active > 0 ? neutral : nil, beat: 0.16) }
        } + graph.hubs.flatMap { hub -> [Port] in
            guard let frame = hubs[hub.id] else { return [] }
            let live = hub.active > 0 ? hubColors[hub.id] ?? neutral : nil
            return [entered.contains(hub.id) ? Port(point: CGPoint(x: frame.minX, y: frame.midY), color: live, beat: 0.38) : nil,
                    left.contains(hub.id) ? Port(point: CGPoint(x: frame.maxX, y: frame.midY), color: live, beat: 0.62) : nil].compactMap { $0 }
        } + graph.sessions.filter { $0.hub != nil }.compactMap { session in
            sessions[session.id].map { Port(point: CGPoint(x: $0.minX, y: $0.midY), color: session.isActive ? color(session.client) : nil, beat: 0.84) }
        }
    }

    // MARK: - Still

    /// The rails and ports, which hold the picture when nothing moves.
    func drawRails(in context: inout GraphicsContext) {
        for beam in beams {
            let tint = Color(beam.colors[0])
            // An active device is neutral, so its rail warms into the tool's color.
            let shading: GraphicsContext.Shading = beam.isActive && beam.hop == 0
                ? .linearGradient(Gradient(stops: [.init(color: .primary.opacity(0.3), location: 0), .init(color: tint.opacity(0.45), location: 0.5)]),
                                  startPoint: beam.curve.start, endPoint: beam.curve.end)
                : .color(tint.opacity(beam.isActive ? 0.45 : 0.2))
            context.stroke(beam.curve.path, with: shading, style: StrokeStyle(lineWidth: beam.width, lineCap: .round))
        }
    }

    func drawPorts(in context: inout GraphicsContext) {
        for port in ports {
            let dot = Path(ellipseIn: CGRect(x: port.point.x - 3, y: port.point.y - 3, width: 6, height: 6))
            context.fill(dot, with: .color(DesignTokens.surface))
            if let color = port.color {
                context.fill(dot, with: .color(Color(color)))
            } else {
                context.fill(dot, with: .color(.primary.opacity(0.16)))
                context.stroke(dot, with: .color(.primary.opacity(0.22)), lineWidth: 0.75)
            }
        }
    }

    // MARK: - Moving

    func drawLight(in context: inout GraphicsContext, at time: Double, dark: Bool) {
        let crest = dark ? Color.white.resolve(in: context.environment) : Color.black.resolve(in: context.environment)
        for beam in beams where beam.isActive { draw(beam, in: &context, at: time, dark: dark, crest: crest) }
        for glow in glows { draw(glow, in: &context, at: time, dark: dark, crest: crest) }
        for port in ports { draw(port, in: &context, at: time, crest: crest) }
    }

    /// Stacked strokes from a wide faint halo to a bright core give the pulse
    /// depth without a blur filter.
    private func draw(_ beam: Beam, in context: inout GraphicsContext, at time: Double, dark: Bool, crest: Color.Resolved) {
        let length = beam.curve.length
        let span = max(54, length * 0.86)
        guard let state = FlowPulse.state(phase: FlowPulse.phase(at: time, hop: beam.hop), length: length, span: span) else { return }
        let tail = state.center - span / 2
        let from = max(0, tail), to = min(length, state.center + span / 2)
        guard to > from + 0.8 else { return }
        let path = beam.curve.slice(from, to)
        let samples = (0...8).map { index -> (location: Double, weight: Double, color: Color.Resolved) in
            let location = Double(index) / 8
            let position = (from + (to - from) * location - tail) / span
            return (location, FlowPulse.profile(position), Self.band(beam.colors, at: position))
        }
        let start = beam.curve.point(at: from), end = beam.curve.point(at: to)
        func stroke(_ width: Double, _ opacity: Double, whiten: Double = 0) {
            let stops = samples.map { sample in
                Gradient.Stop(color: Color(Self.mix(sample.color, crest, sample.weight * whiten)).opacity(sample.weight * opacity * state.envelope),
                              location: sample.location)
            }
            context.stroke(path, with: .linearGradient(Gradient(stops: stops), startPoint: start, endPoint: end),
                           style: StrokeStyle(lineWidth: width, lineCap: .round, lineJoin: .round))
        }
        stroke(beam.width + 8, dark ? 0.10 : 0.07)
        stroke(beam.width + 4, dark ? 0.2 : 0.14)
        stroke(beam.width + 1, dark ? 0.6 : 0.5)
        stroke(max(1.25, beam.width * 0.75), 0.95, whiten: dark ? 0.55 : 0.2)
    }

    /// A light that crosses a card's edge as the pulse passes through it.
    private func draw(_ glow: Glow, in context: inout GraphicsContext, at time: Double, dark: Bool, crest: Color.Resolved) {
        guard let progress = FlowPulse.sweep(at: time, column: glow.column) else { return }
        let strength = sin(.pi * progress)
        let frame = glow.frame.insetBy(dx: 0.5, dy: 0.5)
        let center = frame.minX - frame.width * 0.35 + frame.width * 1.7 * progress
        let reach = frame.width * 0.55
        let color = Color(glow.color), bright = Color(Self.mix(glow.color, crest, dark ? 0.35 : 0.1))
        let shape = Path(roundedRect: frame, cornerRadius: FlowMetrics.radius, style: .continuous)
        func gradient(_ opacity: Double) -> GraphicsContext.Shading {
            .linearGradient(Gradient(colors: [color.opacity(0), color.opacity(0.55 * opacity), bright.opacity(opacity), color.opacity(0.55 * opacity), color.opacity(0)]),
                            startPoint: CGPoint(x: center - reach, y: frame.minY), endPoint: CGPoint(x: center + reach, y: frame.maxY))
        }
        context.fill(shape, with: gradient(0.10 * strength))
        context.stroke(shape, with: gradient(strength), lineWidth: 1.25)
    }

    private func draw(_ port: Port, in context: inout GraphicsContext, at time: Double, crest: Color.Resolved) {
        guard let color = port.color else { return }
        let phase = (time / FlowPulse.cycle).truncatingRemainder(dividingBy: 1)
        let strength = max(0, 1 - abs(phase - port.beat) / 0.08)
        guard strength > 0 else { return }
        func dot(_ radius: Double) -> Path {
            Path(ellipseIn: CGRect(x: port.point.x - radius, y: port.point.y - radius, width: radius * 2, height: radius * 2))
        }
        context.fill(dot(8), with: .radialGradient(Gradient(colors: [Color(color).opacity(0.5 * strength), Color(color).opacity(0)]),
                                                   center: port.point, startRadius: 2, endRadius: 8))
        context.fill(dot(3 + strength), with: .color(Color(Self.mix(color, crest, 0.6 * strength))))
    }

    /// Several tools hold their own band of the pulse instead of blending into one hue.
    private static func band(_ colors: [Color.Resolved], at position: Double) -> Color.Resolved {
        guard colors.count > 1 else { return colors[0] }
        let place = (1 - min(1, max(0, (position - 0.2) / 0.6))) * Double(colors.count - 1)
        let index = min(colors.count - 2, Int(place))
        return mix(colors[index], colors[index + 1], place - Double(index))
    }

    private static func mix(_ a: Color.Resolved, _ b: Color.Resolved, _ share: Double) -> Color.Resolved {
        let t = Float(share)
        return Color.Resolved(red: a.red + (b.red - a.red) * t, green: a.green + (b.green - a.green) * t,
                              blue: a.blue + (b.blue - a.blue) * t, opacity: 1)
    }
}

/// Where cards sit: three columns, each centered against the tallest.
struct FlowMetrics: Equatable {
    static let radius = 14.0
    let width: Double
    let cardHeight: Double
    let rows: [Int]
    var spacing = 9.0
    var gutter = 24.0

    /// Sessions carry the longest text.
    private static let shares = [0.305, 0.33, 0.365]

    var height: Double { columnHeight(rows.max() ?? 0) }

    private func columnHeight(_ count: Int) -> Double { Double(count) * cardHeight + Double(max(0, count - 1)) * spacing }

    func columnWidth(_ column: Int) -> Double { max(0, width - 2 * gutter) * Self.shares[column] }

    func frames(_ ids: [String], column: Int) -> [String: CGRect] {
        let x = (0..<column).reduce(0) { $0 + columnWidth($1) + gutter }
        let top = (height - columnHeight(ids.count)) / 2
        return Dictionary(ids.enumerated().map { index, id in
            (id, CGRect(x: x, y: top + Double(index) * (cardHeight + spacing), width: columnWidth(column), height: cardHeight))
        }, uniquingKeysWith: { first, _ in first })
    }
}
