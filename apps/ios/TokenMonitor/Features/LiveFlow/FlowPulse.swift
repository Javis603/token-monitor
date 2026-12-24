import SwiftUI

/// The travelling light of Live Flow, with the timing and shape desktop uses
/// in `topologyBeams.js`: it leaves a device, passes through a project and
/// lands on a session once per cycle.
nonisolated enum FlowPulse {
    static let cycle = 2.9
    /// When each hop starts, as a share of the cycle. Hop one lands as the
    /// project card lights up, hop two as the session card does.
    static let hopDelay = [0.16, 0.62]
    private static let travelEnd = 0.22
    private static let fadeInEnd = 0.025
    private static let beamEnd = 0.25
    private static let crestOffset = pow(0.5, 1 / 0.88) - 0.5

    struct State {
        let center: Double
        let envelope: Double
    }

    /// Where a pulse of length `span` is on a path of `length`, or nil between pulses.
    static func state(phase: Double, length: Double, span: Double) -> State? {
        guard phase > 0, phase < beamEnd else { return nil }
        if phase <= travelEnd {
            let crest = ease(0.32, 0.04, 0.22, 1, phase / travelEnd) * length
            return State(center: crest - crestOffset * span, envelope: min(1, phase / fadeInEnd))
        }
        let fade = (phase - travelEnd) / (beamEnd - travelEnd)
        return State(center: length + ease(0, 0, 0.58, 1, fade) * span * 0.23 - crestOffset * span, envelope: 1 - fade)
    }

    /// Skewed bell across the pulse, from its tail at 0 to its front at 1.
    static func profile(_ position: Double) -> Double {
        guard position > 0, position < 1 else { return 0 }
        return pow(sin(.pi * pow(position, 0.88)), 1.65)
    }

    /// Position inside a hop's own cycle.
    static func phase(at time: Double, hop: Int) -> Double {
        let value = (time / cycle - hopDelay[hop]).truncatingRemainder(dividingBy: 1)
        return value < 0 ? value + 1 : value
    }

    /// Progress of the light across a card in each column, or nil while it is dark.
    static func sweep(at time: Double, column: Int) -> Double? {
        let window = [0.0...0.21, 0.38...0.62, 0.84...1.0][column]
        let phase = (time / cycle).truncatingRemainder(dividingBy: 1)
        return window.contains(phase) ? (phase - window.lowerBound) / (window.upperBound - window.lowerBound) : nil
    }

    /// CSS `cubic-bezier`, solved by Newton's method.
    private static func ease(_ x1: Double, _ y1: Double, _ x2: Double, _ y2: Double, _ t: Double) -> Double {
        guard t > 0 else { return 0 }
        guard t < 1 else { return 1 }
        var u = t
        for _ in 0..<6 {
            let v = 1 - u
            let slope = 3 * v * v * x1 + 6 * v * u * (x2 - x1) + 3 * u * u * (1 - x2)
            guard abs(slope) > 1e-6 else { break }
            u = min(1, max(0, u - (3 * v * v * u * x1 + 3 * v * u * u * x2 + u * u * u - t) / slope))
        }
        let v = 1 - u
        return 3 * v * v * u * y1 + 3 * v * u * u * y2 + u * u * u
    }
}

/// A link's curve, measured once so a pulse can be placed by distance.
nonisolated struct FlowCurve {
    let start: CGPoint
    let end: CGPoint
    let length: Double
    let path: Path
    private let points: [(point: CGPoint, distance: Double)]

    init(from start: CGPoint, to end: CGPoint) {
        self.start = start
        self.end = end
        let reach = max(12, (end.x - start.x) * 0.48)
        let c1 = CGPoint(x: start.x + reach, y: start.y), c2 = CGPoint(x: end.x - reach, y: end.y)
        path = Path { $0.move(to: start); $0.addCurve(to: end, control1: c1, control2: c2) }
        var points: [(CGPoint, Double)] = [], length = 0.0
        for step in 0...40 {
            let t = Double(step) / 40, v = 1 - t
            let a = v * v * v, b = 3 * v * v * t, c = 3 * v * t * t, d = t * t * t
            let point = CGPoint(x: a * start.x + b * c1.x + c * c2.x + d * end.x,
                                y: a * start.y + b * c1.y + c * c2.y + d * end.y)
            if let last = points.last { length += hypot(point.x - last.0.x, point.y - last.0.y) }
            points.append((point, length))
        }
        self.points = points.map { (point: $0.0, distance: $0.1) }
        self.length = length
    }

    func point(at distance: Double) -> CGPoint {
        guard distance > 0 else { return start }
        guard let upper = points.firstIndex(where: { $0.distance >= distance }), upper > 0 else { return end }
        let a = points[upper - 1], b = points[upper]
        let share = (distance - a.distance) / max(1e-9, b.distance - a.distance)
        return CGPoint(x: a.point.x + (b.point.x - a.point.x) * share, y: a.point.y + (b.point.y - a.point.y) * share)
    }

    func slice(_ from: Double, _ to: Double) -> Path {
        let steps = min(24, max(4, Int((to - from) / 3)))
        return Path { path in
            path.addLines((0...steps).map { point(at: from + (to - from) * Double($0) / Double(steps)) })
        }
    }
}
