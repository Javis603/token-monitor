import SwiftUI

/// Dashboard's time axis ends at the last observation, even during a pause.
nonisolated struct RatePlot: Equatable {
    struct Vertex: Equatable {
        let at: Date
        let position: CGPoint
    }

    let vertices: [Vertex]

    init(history: [LiveTokenRateTracker.Point], now: Date) {
        let visible = history.filter { (0...LiveTokenRateTracker.historyInterval).contains(now.timeIntervalSince($0.at)) }
        guard let first = visible.first, let last = visible.last else { vertices = []; return }
        let span = max(60, last.at.timeIntervalSince(first.at))
        let peak = max(1, visible.map(\.rate).max() ?? 0)
        vertices = visible.map {
            Vertex(at: $0.at, position: CGPoint(x: 1 - last.at.timeIntervalSince($0.at) / span,
                                                y: 1 - $0.rate / peak))
        }
    }

    /// Match by observation time. New points grow out of the tip while expired
    /// ones fold into the first remaining point instead of shifting the series by index.
    struct Transition {
        static let duration = 0.5
        let start: Date
        let from: [Vertex]
        let to: [Vertex]
        let advances: Bool

        init?(from old: [Vertex], to next: [Vertex], start: Date) {
            guard let tip = old.last, let first = next.first,
                  let shared = next.firstIndex(where: { $0.at == tip.at }) else { return nil }
            self.start = start
            // An interrupted transition can still carry an expired prefix.
            let retained = old.suffix(LiveTokenRateTracker.maxPoints)
            let leaving = retained.prefix { $0.at < first.at }
            from = Array(retained) + next.dropFirst(shared + 1).map { Vertex(at: $0.at, position: tip.position) }
            to = leaving.map { Vertex(at: $0.at, position: first.position) } + next
            advances = shared < next.count - 1
        }

        func progress(at date: Date) -> Double {
            let t = min(1, max(0, date.timeIntervalSince(start) / Self.duration))
            return t * t * (3 - 2 * t)
        }

        func frame(_ progress: Double) -> [Vertex] {
            zip(from, to).map { a, b in
                let x = a.position.x + (b.position.x - a.position.x) * progress
                let y = a.position.y + (b.position.y - a.position.y) * progress
                return Vertex(at: b.at, position: CGPoint(x: x, y: y))
            }
        }
    }

    /// Limit the handles to the shallower neighbouring slope. A peak or valley
    /// has a horizontal tangent so the curve never exaggerates a measured rate.
    static func curve(_ points: [CGPoint]) -> Path {
        var path = Path()
        guard let first = points.first else { return path }
        path.move(to: first)
        func slope(_ a: CGPoint, _ b: CGPoint) -> CGFloat {
            b.x > a.x ? (b.y - a.y) / (b.x - a.x) : 0
        }
        var tangent: CGFloat = 0
        for i in points.indices.dropFirst() {
            let a = points[i - 1], b = points[i]
            let left = slope(a, b)
            let right = i + 1 < points.count ? slope(b, points[i + 1]) : 0
            let next: CGFloat = left * right > 0 ? (abs(left) < abs(right) ? left : right) : 0
            let inset = (b.x - a.x) * 0.14
            path.addCurve(to: b, control1: CGPoint(x: a.x + inset, y: a.y + tangent * inset),
                          control2: CGPoint(x: b.x - inset, y: b.y - next * inset))
            tangent = next
        }
        return path
    }
}

struct RateSparkline: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    @State private var transition: RatePlot.Transition?
    @State private var visible = false
    let plot: RatePlot
    let live: Bool

    var body: some View {
        let animate = visible && scenePhase == .active && !reduceMotion
        TimelineView(.animation(minimumInterval: 1 / 60, paused: transition == nil || !animate)) { timeline in
            let motion = animate ? transition : nil
            let progress = motion?.progress(at: timeline.date) ?? 1
            let vertices = motion?.frame(progress) ?? plot.vertices
            let pulse = live && motion?.advances == true ? sin(progress * .pi) : 0
            Canvas { context, size in
                let bottom = size.height - 5
                var baseline = Path()
                baseline.move(to: CGPoint(x: 0, y: bottom))
                baseline.addLine(to: CGPoint(x: size.width, y: bottom))
                context.stroke(baseline, with: .color(.primary.opacity(0.16)), lineWidth: 0.7)
                let points = vertices.map {
                    CGPoint(x: 1 + $0.position.x * (size.width - 6), y: 5 + $0.position.y * (bottom - 5))
                }
                guard let tip = points.last, let first = points.first else { return }
                let line = RatePlot.curve(points)
                var area = line
                area.addLine(to: CGPoint(x: tip.x, y: bottom))
                area.addLine(to: CGPoint(x: first.x, y: bottom))
                area.closeSubpath()
                context.fill(area, with: .linearGradient(Gradient(colors: [.primary.opacity(0.12), .clear]),
                    startPoint: .zero, endPoint: CGPoint(x: 0, y: bottom)))
                context.stroke(line, with: .color(.primary), style: StrokeStyle(lineWidth: 1.6, lineCap: .round))
                let dot = CGRect(x: tip.x - 2.3, y: tip.y - 2.3, width: 4.6, height: 4.6)
                if live {
                    context.fill(Path(ellipseIn: dot.insetBy(dx: -2.5, dy: -2.5)), with: .color(.primary.opacity(0.25)))
                }
                context.fill(Path(ellipseIn: dot.insetBy(dx: -pulse, dy: -pulse)), with: .color(.primary))
            }
        }
        .opacity(live ? 1 : 0.55)
        .onScrollVisibilityChange(threshold: 0.05) { visible = $0 }
        .onChange(of: plot) { old, next in
            let now = Date.now
            let source = transition.map { $0.frame($0.progress(at: now)) } ?? old.vertices
            transition = animate ? .init(from: source, to: next.vertices, start: now) : nil
        }
        .task(id: transition?.start) {
            guard transition != nil else { return }
            try? await Task.sleep(for: .seconds(RatePlot.Transition.duration))
            if !Task.isCancelled { transition = nil }
        }
    }
}
