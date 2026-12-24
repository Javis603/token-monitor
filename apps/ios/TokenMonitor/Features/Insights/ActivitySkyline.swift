import SwiftUI

/// The activity grid seen from above at an angle, each day as tall as its
/// usage: desktop's 3D skyline, held still. One drawing, however many days.
struct ActivitySkyline: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var rise = 0.0
    let model: HeatmapModel
    let selected: Date?
    let color: (Int) -> Color
    let monthLabel: (HeatmapModel.Week) -> String?

    var body: some View {
        SkylineDrawing(rise: rise, model: model, selected: selected, color: color, monthLabel: monthLabel)
            .aspectRatio(SkylineGeometry.aspectRatio, contentMode: .fit)
            .onAppear {
                guard rise == 0 else { return }
                if reduceMotion { rise = 1 } else { withAnimation(.spring(duration: 0.9, bounce: 0.18)) { rise = 1 } }
            }
    }
}

/// Isometric placement. Weeks run down to the right, weekdays down to the left.
nonisolated struct SkylineGeometry {
    static let aspectRatio = 1.75
    let size: CGSize
    let weeks: Int
    private let week: CGVector
    private let day: CGVector
    private let origin: CGPoint
    let tallest: Double

    init(size: CGSize, weeks: Int) {
        self.size = size
        self.weeks = max(1, weeks)
        // The grid's two edges share the width; its slope keeps the front row readable.
        let depth = size.width * 0.17, run = size.width - depth
        week = CGVector(dx: run / Double(self.weeks), dy: size.height * 0.33 / Double(self.weeks))
        day = CGVector(dx: -depth / 7, dy: size.height * 0.23 / 7)
        tallest = size.height * 0.37
        origin = CGPoint(x: depth, y: size.height * 0.34)
    }

    func ground(_ w: Double, _ d: Double) -> CGPoint {
        CGPoint(x: origin.x + week.dx * w + day.dx * d, y: origin.y + week.dy * w + day.dy * d)
    }

    /// The week and weekday under a point on the ground.
    func cell(at point: CGPoint) -> (week: Int, day: Int)? {
        let x = point.x - origin.x, y = point.y - origin.y
        let determinant = week.dx * day.dy - day.dx * week.dy
        guard abs(determinant) > 1e-9 else { return nil }
        let w = (x * day.dy - day.dx * y) / determinant, d = (week.dx * y - week.dy * x) / determinant
        guard w >= 0, w < Double(weeks), d >= 0, d < 7 else { return nil }
        return (Int(w), Int(d))
    }

    /// Desktop's curve, which keeps quiet days visible beside a peak.
    static func height(_ value: Double, peak: Double) -> Double {
        guard value.isFinite, peak.isFinite, value > 0, peak > 0 else { return 0 }
        return 0.05 + pow(min(1, value / peak), 0.65) * 0.95
    }
}

private struct SkylineDrawing: View, Animatable {
    var rise: Double
    let model: HeatmapModel
    let selected: Date?
    let color: (Int) -> Color
    let monthLabel: (HeatmapModel.Week) -> String?

    var animatableData: Double {
        get { rise }
        set { rise = newValue }
    }

    var body: some View {
        Canvas { context, size in
            let geometry = SkylineGeometry(size: size, weeks: model.weeks.count)
            for (column, week) in model.weeks.enumerated() {
                for (row, cell) in week.cells.enumerated() where !cell.isFuture {
                    draw(cell, column: Double(column), row: Double(row), geometry: geometry, in: &context)
                }
            }
            for (column, week) in model.weeks.enumerated() {
                guard let label = monthLabel(week), column < model.weeks.count - 1 else { continue }
                let point = geometry.ground(Double(column), 7)
                context.draw(Text(label).font(.caption2).foregroundStyle(.secondary), at: CGPoint(x: point.x, y: point.y + 5), anchor: .topLeading)
            }
        }
    }

    private func draw(_ cell: HeatmapModel.Cell, column: Double, row: Double, geometry: SkylineGeometry, in context: inout GraphicsContext) {
        let inset = 0.09
        let west = geometry.ground(column + inset, row + inset), north = geometry.ground(column + 1 - inset, row + inset)
        let east = geometry.ground(column + 1 - inset, row + 1 - inset), south = geometry.ground(column + inset, row + 1 - inset)
        let lift = max(1.5, SkylineGeometry.height(cell.tokens, peak: model.peakValue) * geometry.tallest * rise)
        func up(_ point: CGPoint) -> CGPoint { CGPoint(x: point.x, y: point.y - lift) }
        func face(_ points: CGPoint...) -> Path { Path { $0.addLines(points); $0.closeSubpath() } }

        var tint = color(cell.intensity)
        if let selected, !Calendar.current.isDate(selected, inSameDayAs: cell.date) { tint = tint.opacity(0.45) }
        // Backed by the card, so a translucent shade never shows the bar behind it.
        let front = face(up(south), up(east), east, south), side = face(up(north), up(east), east, north)
        let top = face(up(west), up(north), up(east), up(south))
        for (path, shade) in [(front, 0.28), (side, 0.46), (top, 0)] {
            context.fill(path, with: .color(DesignTokens.surface))
            context.fill(path, with: .color(tint))
            if shade > 0 { context.fill(path, with: .color(DesignTokens.shade.opacity(shade * (cell.intensity > 0 ? 1 : 0.4)))) }
        }
        if cell.intensity > 0 { context.stroke(top, with: .color(.white.opacity(0.16)), lineWidth: 0.5) }
    }
}
