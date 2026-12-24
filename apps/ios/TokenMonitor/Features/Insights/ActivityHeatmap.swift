import SwiftUI

/// The activity card body: a readout line, a width-filling weekday × week grid
/// you can press and scrub, flat or as a skyline, and a Less → More legend.
struct ActivityHeatmap: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let model: HeatmapModel
    let metric: UsageMetric
    let currency: AppCurrency

    @AppStorage("activity.flat") private var isFlat = false
    @State private var selectedDay: Date?
    @State private var gridWidth = 0.0

    private let cellGap = 3.0

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            readout

            VStack(alignment: .leading, spacing: 4) {
                if isFlat {
                    monthHeader
                    grid
                } else {
                    skyline
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .onGeometryChange(for: Double.self) { proxy in
                proxy.size.width
            } action: { width in
                gridWidth = width
            }

            HStack(spacing: 12) {
                Picker("View", selection: $isFlat) {
                    Text(verbatim: "3D").tag(false)
                    Text(verbatim: "2D").tag(true)
                }
                .pickerStyle(.segmented)
                .fixedSize()
                .sensoryFeedback(.selection, trigger: isFlat)
                legend
            }
        }
        .animation(reduceMotion ? nil : .snappy(duration: 0.2), value: selectedDay)
    }

    // MARK: - Readout

    @ViewBuilder
    private var readout: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            if let cell = selectedCell {
                Text(selectedReadout(for: cell))
                    .font(.subheadline.monospacedDigit())
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
                Spacer(minLength: 4)
                Button {
                    selectedDay = nil
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.subheadline)
                        .foregroundStyle(.tertiary)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Clear selection")
            } else {
                HStack(alignment: .firstTextBaseline, spacing: 0) {
                    Text(verbatim: "\(rangeLabel) · ")
                    Text("\(model.activeDays) active days")
                }
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .lineLimit(1)
                .minimumScaleFactor(0.8)
            }
        }
        .frame(minHeight: 20)
    }

    private var rangeLabel: String {
        let weekCount = model.weeks.count
        if weekCount >= 50 {
            return String(localized: "Past year", locale: locale)
        }
        return String(localized: "Past \(weekCount) weeks", locale: locale)
    }

    private var selectedCell: HeatmapModel.Cell? {
        selectedDay.flatMap { model.cell(on: $0) }
    }

    private func selectedReadout(for cell: HeatmapModel.Cell) -> String {
        var parts = [
            cell.date.formatted(
                .dateTime.weekday(.abbreviated).month(.abbreviated).day()
                    .locale(locale)
            )
        ]
        if cell.tokens.isFinite {
            parts.append(String(localized: "\(MetricFormatter.tokens(cell.tokens)) tokens", locale: locale))
        }
        if cell.cost.isFinite {
            parts.append(
                MetricFormatter.currencyFromUSD(cell.cost, currency: currency)
            )
        }
        return parts.joined(separator: " · ")
    }

    // MARK: - Grid

    private var cellWidth: Double {
        HeatmapModel.cellSize(
            forWidth: gridWidth,
            columns: model.weeks.count,
            gap: cellGap
        )
    }

    private var monthHeader: some View {
        HStack(spacing: cellGap) {
            ForEach(model.weeks) { week in
                ZStack(alignment: .leading) {
                    if let label = monthLabel(for: week) {
                        Text(label)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                    }
                }
                .frame(width: cellWidth, height: 14, alignment: .leading)
            }
        }
        .accessibilityHidden(true)
    }

    private var grid: some View {
        HStack(alignment: .top, spacing: cellGap) {
            ForEach(model.weeks) { week in
                VStack(spacing: cellGap) {
                    ForEach(week.cells) { cell in
                        dayCell(cell)
                    }
                }
            }
        }
        .modifier(picking(cell(at:)))
    }

    private var skyline: some View {
        ActivitySkyline(model: model, selected: selectedCell?.date, color: color(for:), monthLabel: monthLabel(for:))
            .modifier(picking { point in
                let size = CGSize(width: gridWidth, height: gridWidth / SkylineGeometry.aspectRatio)
                let place = SkylineGeometry(size: size, weeks: model.weeks.count).cell(at: point)
                return place.flatMap { model.cell(atColumn: $0.week, row: $0.day) }.flatMap { $0.isFuture ? nil : $0 }
            })
    }

    private func picking(_ cell: @escaping (CGPoint) -> HeatmapModel.Cell?) -> some ViewModifier {
        DayPicking(selectedDay: $selectedDay, cell: cell, reading: accessibilityReadout, step: stepSelection)
    }

    private func dayCell(_ cell: HeatmapModel.Cell) -> some View {
        let isSelected = selectedCell?.date == cell.date
        let isToday = Calendar.current.isDateInToday(cell.date)
        return RoundedRectangle(cornerRadius: 3)
            .fill(cell.isFuture ? Color.clear : color(for: cell.intensity))
            .overlay {
                if isSelected {
                    RoundedRectangle(cornerRadius: 3)
                        .stroke(.primary.opacity(0.9), lineWidth: 1.5)
                } else if isToday {
                    RoundedRectangle(cornerRadius: 3)
                        .stroke(.secondary.opacity(0.6), lineWidth: 0.75)
                }
            }
            .frame(width: cellWidth, height: cellWidth)
    }

    private func cell(at point: CGPoint) -> HeatmapModel.Cell? {
        let pitch = cellWidth + cellGap
        let column = Int(floor(point.x / pitch))
        let row = Int(floor(point.y / pitch))
        guard let cell = model.cell(atColumn: column, row: row), !cell.isFuture else {
            return nil
        }
        return cell
    }

    private func stepSelection(_ direction: AccessibilityAdjustmentDirection) {
        let days = model.weeks.flatMap(\.cells).filter { !$0.isFuture }
        guard !days.isEmpty else { return }
        let index = selectedDay.flatMap { date in
            days.firstIndex { Calendar.current.isDate($0.date, inSameDayAs: date) }
        }
        switch direction {
        case .increment:
            selectedDay = days[min(days.count - 1, (index ?? days.count - 1) + 1)].date
        case .decrement:
            selectedDay = days[max(0, (index ?? days.count) - 1)].date
        @unknown default:
            break
        }
    }

    private var accessibilityReadout: String {
        if let cell = selectedCell {
            return selectedReadout(for: cell)
        }
        return String(localized: "\(model.activeDays) active days", locale: locale)
    }

    // MARK: - Legend + colours

    private var legend: some View {
        HStack(spacing: 4) {
            Spacer()
            Text("Less")
            ForEach(0...4, id: \.self) { level in
                RoundedRectangle(cornerRadius: 2)
                    .fill(color(for: level))
                    .frame(width: 8, height: 8)
            }
            Text("More")
        }
        .font(.caption2)
        .foregroundStyle(.secondary)
        .accessibilityHidden(true)
    }

    private func monthLabel(for week: HeatmapModel.Week) -> String? {
        guard let date = week.cells.first?.date else {
            return nil
        }

        if week.index > 0,
           let previousDate = model.weeks[week.index - 1].cells.first?.date {
            let calendar = Calendar.autoupdatingCurrent
            let sameYear = calendar.component(.year, from: date)
                == calendar.component(.year, from: previousDate)
            let sameMonth = calendar.component(.month, from: date)
                == calendar.component(.month, from: previousDate)
            if sameYear && sameMonth {
                return nil
            }
        }

        return date.formatted(
            .dateTime
                .month(.abbreviated)
                .locale(locale)
        )
    }

    private func color(for intensity: Int) -> Color {
        guard intensity > 0 else {
            return Color(uiColor: .quaternarySystemFill)
        }
        if colorScheme == .light {
            return DesignTokens.usage.opacity([0, 0.18, 0.4, 0.68, 1][min(4, intensity)])
        }
        return switch intensity {
        case 1:
            Color(red: 90 / 255, green: 170 / 255, blue: 1).opacity(0.18)
        case 2:
            Color(red: 120 / 255, green: 190 / 255, blue: 1).opacity(0.45)
        case 3:
            Color(red: 150 / 255, green: 210 / 255, blue: 1).opacity(0.8)
        default:
            Color(red: 180 / 255, green: 230 / 255, blue: 1)
        }
    }
}

/// Tap a day, or press and slide. A plain drag stays with the page's scroll.
private struct DayPicking: ViewModifier {
    @Binding var selectedDay: Date?
    let cell: (CGPoint) -> HeatmapModel.Cell?
    let reading: String
    let step: (AccessibilityAdjustmentDirection) -> Void

    func body(content: Content) -> some View {
        content
            .contentShape(.rect)
            .gesture(tap.exclusively(before: scrub))
            .sensoryFeedback(.selection, trigger: selectedDay) { _, day in day != nil }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text("Activity heatmap"))
            .accessibilityValue(Text(verbatim: reading))
            .accessibilityAdjustableAction(step)
    }

    private var tap: some Gesture {
        SpatialTapGesture().onEnded { value in
            guard let date = cell(value.location)?.date else { return }
            selectedDay = selectedDay == date ? nil : date
        }
    }

    private var scrub: some Gesture {
        LongPressGesture(minimumDuration: 0.15)
            .sequenced(before: DragGesture(minimumDistance: 0))
            .onChanged { value in
                if case let .second(true, drag?) = value, let cell = cell(drag.location) { selectedDay = cell.date }
            }
    }
}
