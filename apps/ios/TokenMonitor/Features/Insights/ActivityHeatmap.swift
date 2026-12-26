import SwiftUI

struct ActivitySection: View {
    @Environment(AppPreferences.self) private var preferences
    @Environment(\.locale) private var locale
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var metric = UsageMetric.tokens
    @State private var gridWidth = 0.0
    let history: UsageHistory

    var body: some View {
        PageSection {
            SectionHeader(title: "Activity") { UsageMetricPicker(metric: $metric) }
        } content: {
            SurfaceCard {
                VStack(alignment: .leading, spacing: 14) {
                    let columns = HeatmapModel.columnCount(forWidth: gridWidth)
                    ActivityHeatmap(
                        model: .make(days: history.daily ?? [], metric: metric, weekCount: columns),
                        currency: preferences.currency,
                        gridWidth: gridWidth
                    )
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .onGeometryChange(for: Double.self) { $0.size.width } action: { gridWidth = $0 }
                    if let summary = history.summary {
                        streaks(summary)
                    }
                }
            }
        }
    }

    @ViewBuilder private func streaks(_ summary: HistorySummary) -> some View {
        if summary.lifetimeActiveDays != nil || summary.currentStreak != nil || summary.longestStreak != nil {
            Divider()
            let layout = dynamicTypeSize.isAccessibilitySize
                ? AnyLayout(VStackLayout(alignment: .leading, spacing: 12))
                : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 10))
            layout {
                if let active = summary.lifetimeActiveDays {
                    MetricCell(title: "Lifetime active days", value: MetricFormatter.days(active, locale: locale))
                }
                if let current = summary.currentStreak {
                    MetricCell(title: "Current streak", value: MetricFormatter.days(current, locale: locale))
                }
                if let longest = summary.longestStreak {
                    MetricCell(title: "Longest streak", value: MetricFormatter.days(longest, locale: locale))
                }
            }
        }
    }
}

/// A week per column. A tap or a long press reads a day without hijacking vertical scrolling.
private struct ActivityHeatmap: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.locale) private var locale
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let model: HeatmapModel
    let currency: AppCurrency
    let gridWidth: Double
    @State private var selectedDay: Date?

    private let cellGap = 3.0

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if model.peakValue.isFinite {
                readout
                VStack(alignment: .leading, spacing: 4) {
                    monthHeader
                    grid
                }
                legend
            } else {
                Label("No data", systemImage: "calendar")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
        }
        .animation(reduceMotion ? nil : .snappy(duration: 0.2), value: selectedDay)
    }

    // MARK: - Readout

    private var readout: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            if let cell = selectedCell {
                Text(cell.readout(currency: currency, locale: locale))
                    .font(.subheadline.monospacedDigit())
                    .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 2)
                    .minimumScaleFactor(0.8)
                    .accessibilityLabel(Text(verbatim: accessibilityReadout))
                Spacer(minLength: 4)
                Button {
                    selectedDay = nil
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .frame(width: DesignTokens.controlHeight, height: DesignTokens.controlHeight)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .padding(.vertical, -12)
                .padding(.trailing, -10)
                .accessibilityLabel("Clear selection")
            } else {
                HStack(alignment: .firstTextBaseline, spacing: 0) {
                    if model.weeks.count >= 50 {
                        Text("Past year")
                    } else {
                        Text("Past \(model.weeks.count) weeks")
                    }
                    Text(verbatim: " · ")
                    Text("\(model.activeDays) active days")
                }
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 2)
                .minimumScaleFactor(0.8)
            }
        }
        .frame(minHeight: 20)
    }

    private var selectedCell: HeatmapModel.Cell? {
        selectedDay.flatMap { model.cell(on: $0) }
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
        .modifier(DayPicking(selectedDay: $selectedDay, cell: cell(at:), reading: accessibilityReadout, step: stepSelection))
    }

    private func dayCell(_ cell: HeatmapModel.Cell) -> some View {
        let isSelected = selectedDay == cell.date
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
            return cell.readout(currency: currency, locale: locale, spoken: true)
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

        let calendar = Calendar.autoupdatingCurrent
        // A partial first month can have just one column before the next label.
        if week.index == 0 {
            if model.weeks.count > 2, let third = model.weeks[2].cells.first?.date,
               !calendar.isDate(date, equalTo: third, toGranularity: .month) { return nil }
        } else {
            guard week.index < model.weeks.count - 1,
                  let previous = model.weeks[week.index - 1].cells.first?.date,
                  !calendar.isDate(date, equalTo: previous, toGranularity: .month) else { return nil }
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
