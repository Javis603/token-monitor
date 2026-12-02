import Charts
import SwiftUI

struct DashboardTrends: View {
    let history: UsageHistory
    let columns: Int

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var range = 30
    @State private var metric = TrendMetric.tokens
    @State private var candles = false
    @State private var byModel = false
    @State private var selectedDay: HistoryDay?

    var body: some View {
        let window = TrendWindow(history.daily ?? [], range: range)
        DashboardCardLayout(columns: columns) {
            SurfaceCard {
                VStack(alignment: .leading, spacing: 12) {
                    SectionHeader("Usage trend") {
                        Picker("Range", selection: $range) {
                            ForEach([7, 30, 90, 365], id: \.self) { Text("\($0) days").tag($0) }
                            Text("All").tag(0)
                        }
                        .pickerStyle(.menu)
                    }
                    if dynamicTypeSize.isAccessibilitySize {
                        VStack(alignment: .leading) { chartStyle; metricPicker }
                            .pickerStyle(.menu)
                    } else {
                        ViewThatFits(in: .horizontal) {
                            HStack { chartStyle; metricPicker }.fixedSize(horizontal: true, vertical: false)
                            VStack(alignment: .leading) { chartStyle; metricPicker }
                        }
                        .pickerStyle(.segmented)
                    }
                    if window.rows.isEmpty {
                        Text("No Usage Yet").foregroundStyle(.secondary)
                    } else {
                        if !candles, window.hasBreakdowns {
                            Picker("Group by", selection: $byModel) {
                                Text("By tool").tag(false)
                                Text("By model").tag(true)
                            }
                            .pickerStyle(.menu)
                        }
                        TrendPlot(window: window, metric: metric, byModel: byModel, candles: candles)
                    }
                }
            }
            if !window.rows.isEmpty {
                SurfaceCard {
                    VStack(alignment: .leading, spacing: 10) {
                        SectionHeader("Daily breakdown")
                        ForEach(window.rows.suffix(7).reversed()) { row in
                            ledgerRow(row)
                        }
                        if window.rows.count > 7 {
                            NavigationLink("All days") {
                                List(window.rows.reversed()) { row in ledgerRow(row) }
                                    .navigationTitle("Daily breakdown")
                                    .toolbar { AppNavigationItems() }
                            }
                            .font(.subheadline.weight(.semibold))
                        }
                    }
                }
            }
        }
        .sheet(item: $selectedDay) { day in
            NavigationStack {
                List {
                    LabeledContent("Tokens", value: tokenText(day.tokens))
                    LabeledContent("Cost", value: costText(day))
                    if let messages = day.messages {
                        LabeledContent("Messages", value: MetricFormatter.exactTokens(messages))
                    }
                    ForEach([false, true], id: \.self) { models in
                        let buckets = (models ? day.perModel : day.perClient) ?? [:]
                        if !buckets.isEmpty {
                            Section(LocalizedStringKey(models ? "Models" : "Tools")) {
                                ForEach(buckets.keys.sorted {
                                    let left = buckets[$0]?.tokens ?? 0
                                    let right = buckets[$1]?.tokens ?? 0
                                    return left == right ? $0 < $1 : left > right
                                }, id: \.self) { key in
                                    LabeledContent {
                                        Text(tokenText(buckets[key]?.tokens)).monospacedDigit()
                                    } label: {
                                        Text(models ? key : ClientPresentation.displayName(for: key))
                                    }
                                }
                            }
                        }
                    }
                }
                .navigationTitle(day.localDateValue?.formatted(.dateTime.year().month().day().locale(locale)) ?? day.id)
                .toolbar { AppNavigationItems() }
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { Button("Done") { selectedDay = nil } }
            }
            .presentationDetents([.medium, .large])
        }
    }

    private var chartStyle: some View {
        Picker("Chart type", selection: $candles) {
            Text("Bars").tag(false)
            Text("K-line").tag(true)
        }
    }

    private var metricPicker: some View {
        Picker("Metric", selection: $metric) {
            ForEach(TrendMetric.allCases) { Text(LocalizedStringKey($0.label)).tag($0) }
        }
    }

    @Environment(\.tokenUnits) private var tokenUnits
    @Environment(\.locale) private var locale
    @Environment(AppPreferences.self) private var preferences

    private func tokenText(_ value: Double?) -> String {
        value.map { MetricFormatter.tokens($0, units: tokenUnits, locale: locale) } ?? "—"
    }

    private func costText(_ day: HistoryDay) -> String {
        day.cost.map { MetricFormatter.historyCostFromUSD($0, unpricedTokens: day.unpricedTokens, currency: preferences.currency) } ?? "—"
    }

    private func ledgerRow(_ row: TrendWindow.Row) -> some View {
        Button {
            selectedDay = row.day
        } label: {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline) {
                    ledgerDate(row)
                    Spacer(minLength: 8)
                    ledgerAmounts(row)
                }
                VStack(alignment: .leading, spacing: 3) {
                    ledgerDate(row)
                    ledgerAmounts(row)
                }
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
    }

    private func ledgerDate(_ row: TrendWindow.Row) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(row.date, format: .dateTime.month().day().locale(locale)).font(.subheadline.weight(.medium))
            if let top = row.day.perClient?.max(by: { ($0.value.tokens ?? 0) < ($1.value.tokens ?? 0) }),
               (top.value.tokens ?? 0) > 0 {
                Text(ClientPresentation.displayName(for: top.key)).font(.caption).foregroundStyle(.secondary)
            }
        }
    }

    private func ledgerAmounts(_ row: TrendWindow.Row) -> some View {
        VStack(alignment: .trailing, spacing: 2) {
            Text(tokenText(row.day.tokens)).font(.subheadline.weight(.semibold))
            HStack(spacing: 6) {
                Text(costText(row.day))
                if let delta = row.delta {
                    Text(delta, format: .percent.precision(.fractionLength(0)).sign(strategy: .always(includingZero: false)))
                        .foregroundStyle(delta >= 0 ? .teal : .orange)
                }
            }
            .font(.caption)
            .foregroundStyle(.secondary)
        }
        .monospacedDigit()
    }
}

// Keep absent calendar days as gaps. The ledger delta compares consecutive
// observed days; OHLC uses only actual readings, including an explicit zero.
private struct TrendWindow {
    struct Row: Identifiable {
        let slot: Int
        let date: Date
        let day: HistoryDay
        let delta: Double?
        var id: String { day.id }
    }

    let start: Date
    let count: Int
    let rows: [Row]

    init(_ days: [HistoryDay], range: Int) {
        let calendar = Calendar.current
        let today = calendar.startOfDay(for: .now)
        let dated = days.compactMap { day in day.localDateValue.map { ($0, day) } }.sorted { $0.0 < $1.0 }
        let end = max(today, dated.last?.0 ?? today)
        let first = range == 0 ? (dated.first?.0 ?? end) : (calendar.date(byAdding: .day, value: 1 - range, to: end) ?? end)
        start = first
        count = 1 + (calendar.dateComponents([.day], from: first, to: end).day ?? 0)
        var previous: (date: Date, day: HistoryDay)?
        rows = dated.compactMap { date, day in
            defer { previous = (date, day) }
            guard date >= first,
                  let slot = calendar.dateComponents([.day], from: first, to: date).day else { return nil }
            let delta: Double?
            if let previous, let baseline = previous.day.tokens, baseline > 0, let current = day.tokens,
               calendar.dateComponents([.day], from: previous.date, to: date).day == 1 {
                delta = (current - baseline) / baseline
            } else {
                delta = nil
            }
            return Row(slot: slot, date: date, day: day, delta: delta)
        }
    }

    var hasBreakdowns: Bool {
        rows.contains { !($0.day.perClient ?? [:]).isEmpty || !($0.day.perModel ?? [:]).isEmpty }
    }

    func date(at slot: Int) -> Date {
        Calendar.current.date(byAdding: .day, value: slot, to: start) ?? start
    }
}

private struct TrendPlot: View {
    let window: TrendWindow
    let metric: TrendMetric
    let byModel: Bool
    let candles: Bool

    @Environment(AppPreferences.self) private var preferences
    @Environment(\.tokenUnits) private var tokenUnits
    @Environment(\.locale) private var locale
    @State private var width: CGFloat = 320
    @State private var selectedSlot: Double?

    var body: some View {
        let plot = PlotData(window, metric: metric, byModel: byModel, candles: candles, width: width)
        VStack(alignment: .leading, spacing: 8) {
            if metric == .cost, window.rows.contains(where: { ($0.day.unpricedTokens ?? 0) > 0 }) {
                Text("Known cost only").foregroundStyle(.secondary)
            }
            Chart {
                if candles {
                    ForEach(plot.candles) { candle in
                        let tint: Color = candle.close >= candle.open ? .teal : .orange
                        RuleMark(x: .value("Date", candle.center), yStart: .value("Low", candle.low), yEnd: .value("High", candle.high))
                            .foregroundStyle(tint)
                        if candle.open == candle.close {
                            RuleMark(xStart: .value("Date", candle.left), xEnd: .value("Date", candle.right), y: .value(metric.label, candle.close))
                                .foregroundStyle(tint)
                        } else {
                            RectangleMark(xStart: .value("Date", candle.left), xEnd: .value("Date", candle.right),
                                          yStart: .value("Open", min(candle.open, candle.close)), yEnd: .value("Close", max(candle.open, candle.close)))
                                .foregroundStyle(tint)
                        }
                    }
                } else {
                    ForEach(plot.bars) { bar in
                        RectangleMark(xStart: .value("Date", Double(bar.slot) - 0.36), xEnd: .value("Date", Double(bar.slot) + 0.36),
                                      yStart: .value(metric.label, bar.bottom), yEnd: .value(metric.label, bar.top))
                            .foregroundStyle(plot.color(bar.series))
                            .accessibilityLabel(plot.label(bar.series, byModel: byModel) + ", " + window.date(at: bar.slot).formatted(.dateTime.month().day().locale(locale)))
                            .accessibilityValue(format(bar.top - bar.bottom))
                    }
                }
                if let selectedSlot {
                    RuleMark(x: .value("Date", selectedSlot.rounded())).foregroundStyle(.secondary.opacity(0.5))
                }
            }
            .chartXScale(domain: -0.5...(Double(window.count) - 0.5))
            .chartXAxis {
                AxisMarks(values: Array(Set([0, (window.count - 1) / 2, window.count - 1])).sorted()) { axis in
                    if let slot = axis.as(Int.self) {
                        AxisValueLabel(centered: false, anchor: slot == 0 ? .topLeading : slot == window.count - 1 ? .topTrailing : .top) {
                            Text(window.date(at: slot), format: .dateTime.month().day().locale(locale))
                        }
                    }
                }
            }
            .chartYAxis {
                AxisMarks(position: .leading, values: .automatic(desiredCount: 4)) { axis in
                    AxisGridLine()
                    if let value = axis.as(Double.self) { AxisValueLabel { Text(format(value)) } }
                }
            }
            .chartXSelection(value: $selectedSlot)
            .frame(height: 200)
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
            .onChange(of: window.start) { selectedSlot = nil }
            if let slot = selectedSlot.map({ Int($0.rounded()) }), (0..<window.count).contains(slot) {
                if candles, let candle = plot.candles.first(where: { $0.first <= slot && slot <= $0.last }) {
                    Text(window.date(at: candle.first).formatted(.dateTime.month().day().locale(locale)) + " – " +
                         window.date(at: candle.last).formatted(.dateTime.month().day().locale(locale)))
                    Text("Open \(format(candle.open)) · Close \(format(candle.close))")
                    Text("Low \(format(candle.low)) · High \(format(candle.high))")
                } else {
                    let day = window.rows.first { $0.slot == slot }?.day
                    let value = metric == .tokens ? day?.tokens : day?.cost
                    Text(window.date(at: slot), format: .dateTime.month().day().locale(locale))
                    Text(value.map { format($0, unpriced: day?.unpricedTokens) } ?? "—")
                }
            }
            if !candles, plot.series.contains(where: { if case .named = $0 { true } else { false } }) {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 12) { legend(plot) }.fixedSize()
                    LazyVGrid(columns: [GridItem(.adaptive(minimum: 110), alignment: .leading)], alignment: .leading) {
                        legend(plot)
                    }
                }
            }
        }
        .font(.caption.monospacedDigit())
    }

    private func legend(_ plot: PlotData) -> some View {
        ForEach(Array(plot.series.indices), id: \.self) { index in
            HStack(spacing: 4) {
                Circle().fill(plot.color(index)).frame(width: 7, height: 7)
                Text(plot.label(index, byModel: byModel))
            }
        }
    }

    private func format(_ value: Double, unpriced: Double? = nil) -> String {
        metric == .tokens
            ? MetricFormatter.tokens(value, units: tokenUnits, locale: locale)
            : MetricFormatter.historyCostFromUSD(value, unpricedTokens: unpriced, currency: preferences.currency)
    }
}

private struct PlotData {
    struct Bar: Identifiable {
        let slot: Int
        let series: Int
        let bottom: Double
        let top: Double
        var id: Int { slot * 8 + series }
    }

    struct Candle: Identifiable {
        let first: Int, last: Int
        let open: Double, close: Double, low: Double, high: Double
        var id: Int { first }
        var center: Double { Double(first + last) / 2 }
        var left: Double { center - Double(last - first + 1) * 0.3 }
        var right: Double { center + Double(last - first + 1) * 0.3 }
    }

    // Reserve a final neutral series for small contributors and for older
    // history that includes a daily total without the corresponding breakdown.
    enum Series { case named(String), other, total }
    let series: [Series]
    let bars: [Bar]
    let candles: [Candle]

    init(_ window: TrendWindow, metric: TrendMetric, byModel: Bool, candles: Bool, width: CGFloat) {
        let values = window.rows.compactMap { row -> (row: TrendWindow.Row, value: Double)? in
            guard let value = metric == .tokens ? row.day.tokens : row.day.cost else { return nil }
            return (row, value)
        }
        if candles {
            let target = max(8, Int(((width - 50) / 24).rounded()))
            let size = window.count <= 10 ? 2 : max(3, Int((Double(window.count) / Double(target)).rounded()))
            let grouped = Dictionary(grouping: values) { (window.count - 1 - $0.row.slot) / size }
            self.candles = grouped.keys.sorted(by: >).compactMap { index in
                guard let days = grouped[index], let open = days.first?.value, let close = days.last?.value else { return nil }
                let last = window.count - 1 - index * size
                return Candle(first: max(0, last - size + 1), last: last, open: open, close: close,
                              low: days.map(\.value).min() ?? open, high: days.map(\.value).max() ?? close)
            }
            series = []
            bars = []
            return
        }

        self.candles = []
        var totals: [String: Double] = [:]
        let stacks = values.map { row, value in
            let detail = (byModel ? row.day.perModel : row.day.perClient) ?? [:]
            let segments = detail.compactMapValues { metric == .tokens ? $0.tokens : $0.cost }.filter { $0.value > 0 }
            for (key, amount) in segments { totals[key, default: 0] += amount }
            return (row.slot, value, segments)
        }
        let keys = totals.keys.sorted { totals[$0] == totals[$1] ? $0 < $1 : totals[$0, default: 0] > totals[$1, default: 0] }.prefix(5)
        var hasOther = false
        var bars: [Bar] = []
        for (slot, value, segments) in stacks {
            var bottom = 0.0
            for (index, key) in keys.enumerated() {
                if let amount = segments[key] {
                    bars.append(Bar(slot: slot, series: index, bottom: bottom, top: bottom + amount))
                    bottom += amount
                }
            }
            if value - bottom > max(1e-12, value * 1e-12) {
                hasOther = true
                bars.append(Bar(slot: slot, series: keys.count, bottom: bottom, top: value))
            }
        }
        self.bars = bars
        series = keys.map(Series.named) + (hasOther ? [keys.isEmpty ? .total : .other] : [])
    }

    func color(_ index: Int) -> Color {
        if case .other = series[index] { return .secondary }
        let palette: [Color] = [.teal, .blue, .orange, .purple, .pink]
        return palette[index % palette.count]
    }

    func label(_ index: Int, byModel: Bool) -> String {
        switch series[index] {
        case .named(let key): byModel ? key : ClientPresentation.displayName(for: key)
        case .other: String(localized: "Other")
        case .total: String(localized: "Total")
        }
    }
}
