import SwiftUI

/// Trend card: metric + range pickers, a big total/selection readout with the
/// range peak trailing, and the smooth area chart. `compact` (Overview) fixes
/// it to tokens over 30 days with no pickers.
struct InsightTrendCard: View {
    @Environment(AppPreferences.self) private var preferences
    @Environment(\.locale) private var locale
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @ScaledMetric(relativeTo: .body) private var chartHeight = 170

    let history: UsageHistory
    var compact = false

    @State private var metric: TrendMetric = .tokens
    @State private var range: TrendRange = .days30
    @State private var selection: Date?

    enum TrendRange: String, CaseIterable, Identifiable {
        case days30
        case days90
        case year

        var id: Self { self }

        /// Days covered; the two long ranges chart weekly buckets.
        var dayCount: Int {
            switch self {
            case .days30: 30
            case .days90: 90
            case .year: 365
            }
        }

        func dateWindow(endingAt date: Date, calendar: Calendar = .current) -> ClosedRange<Date> {
            let end = calendar.startOfDay(for: date)
            let start = calendar.date(byAdding: .day, value: 1 - dayCount, to: end) ?? end
            return start...end
        }

        var aggregatesWeekly: Bool { self != .days30 }

        var label: String {
            switch self {
            case .days30: "30 days"
            case .days90: "90 days"
            case .year: "1 year"
            }
        }

        var totalCaption: String {
            switch self {
            case .days30: "30-day total"
            case .days90: "90-day total"
            case .year: "1-year total"
            }
        }
    }

    private var activeMetric: TrendMetric { compact ? .tokens : metric }
    private var activeRange: TrendRange { compact ? .days30 : range }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if !compact {
                controls
            }

            readout

            if buckets.isEmpty {
                Label("No Usage Yet", systemImage: "chart.xyaxis.line")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            } else {
                UsageTrendChart(days: buckets, rangeLabel: activeRange.label, metric: activeMetric, selection: $selection)
                    .frame(height: compact ? chartHeight * 0.75 : chartHeight)
            }
        }
        .task {
            #if DEBUG
            guard ProcessInfo.processInfo.arguments.contains("--sample-trend-select") else { return }
            selection = buckets.dropFirst(buckets.count / 2).first?.localDateValue
            #endif
        }
        .onChange(of: activeRange) { _, _ in selection = nil }
    }

    private var controls: some View {
        let layout = dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 10))
            : AnyLayout(HStackLayout(alignment: .center, spacing: 12))
        return layout {
            Picker("Metric", selection: $metric) {
                ForEach(TrendMetric.allCases) { metric in
                    Text(LocalizedStringKey(metric.label)).tag(metric)
                }
            }
            .pickerStyle(.segmented)
            .frame(maxWidth: dynamicTypeSize.isAccessibilitySize ? .infinity : 160)

            if !dynamicTypeSize.isAccessibilitySize { Spacer(minLength: 0) }

            Picker("Range", selection: $range) {
                ForEach(TrendRange.allCases) { range in
                    Text(LocalizedStringKey(range.label)).tag(range)
                }
            }
            .pickerStyle(.segmented)
            .frame(maxWidth: dynamicTypeSize.isAccessibilitySize ? .infinity : 176)
        }
        .labelsHidden()
        .sensoryFeedback(.selection, trigger: metric)
        .sensoryFeedback(.selection, trigger: range)
    }

    /// Big value: the selected bucket while scrubbing, else the range total.
    private var readout: some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(headlineValue)
                    .font(.system(.title2, design: .rounded, weight: .semibold))
                    .monospacedDigit()
                    .contentTransition(.numericText())
                Text(LocalizedStringKey(headlineCaption))
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Spacer(minLength: 8)
            Text("Peak \(formatted(peakValue, unpricedTokens: peakUnpricedTokens))")
                .font(.caption.monospacedDigit())
                .foregroundStyle(.secondary)
        }
    }

    private var headlineValue: String {
        if let day = selectedBucket {
            return formatted(activeMetric == .tokens ? day.tokens ?? 0 : day.cost ?? 0, unpricedTokens: day.unpricedTokens)
        }
        return formatted(rangeTotal, unpricedTokens: validDays.compactMap(\.unpricedTokens).reduce(0, +))
    }

    private var headlineCaption: String {
        if let day = selectedBucket, let date = day.localDateValue {
            return date.formatted(
                .dateTime.weekday(.abbreviated).month(.abbreviated).day()
                    .locale(locale)
            )
        }
        return activeRange.totalCaption
    }

    private var selectedBucket: HistoryDay? {
        guard let selection else { return nil }
        return buckets.min {
            abs(($0.localDateValue ?? .distantPast).timeIntervalSince(selection))
                < abs(($1.localDateValue ?? .distantPast).timeIntervalSince(selection))
        }
    }

    /// Days in range with a finite, non-negative value for the metric —
    /// missing days are gaps, not zeros.
    private var validDays: [HistoryDay] {
        let window = activeRange.dateWindow(endingAt: .now)
        return (history.daily ?? [])
            .filter { day in
                guard let date = day.localDateValue, window.contains(date) else { return false }
                let value = activeMetric == .tokens ? day.tokens : day.cost
                return value.map { $0.isFinite && $0 >= 0 } ?? false
            }
            .sorted { ($0.localDateValue ?? .distantPast) < ($1.localDateValue ?? .distantPast) }
    }

    private var buckets: [HistoryDay] {
        if !activeRange.aggregatesWeekly {
            return validDays
        }
        return UsageHistory.weeklyBuckets(validDays).filter { day in
            (activeMetric == .tokens ? day.tokens : day.cost)?.isFinite == true
        }
    }

    private var rangeTotal: Double {
        validDays.reduce(0) {
            $0 + (activeMetric == .tokens ? $1.tokens ?? 0 : $1.cost ?? 0)
        }
    }

    private var peakValue: Double {
        buckets.map { activeMetric == .tokens ? $0.tokens ?? 0 : $0.cost ?? 0 }.max() ?? 0
    }

    private var peakUnpricedTokens: Double {
        // Any unpriced bucket can exceed the largest known subtotal.
        buckets.compactMap(\.unpricedTokens).reduce(0, +)
    }

    private func formatted(_ value: Double, unpricedTokens: Double? = nil) -> String {
        activeMetric == .tokens
            ? MetricFormatter.tokens(value)
            : MetricFormatter.historyCostFromUSD(value, unpricedTokens: unpricedTokens, currency: preferences.currency)
    }
}
