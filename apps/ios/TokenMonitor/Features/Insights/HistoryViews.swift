import SwiftUI

struct MonthlyHistorySection: View {
    let months: [HistoryMonth]

    var body: some View {
        let recent = Array(months.newestFirst.prefix(3))
        if !recent.isEmpty {
            let maximum = UsageRowPresentation.maximum(recent.map(\.tokens))
            PageSection("Monthly history", route: months.count > recent.count ? .monthlyHistory : nil) {
                SurfaceCard(padding: 0) {
                    VStack(spacing: 0) {
                        ForEach(recent) { month in
                            HistoryRow(month: month, maximum: maximum)
                                .padding(.horizontal, DesignTokens.cardPadding)
                                .padding(.vertical, DesignTokens.rowPadding)
                            if month.id != recent.last?.id { Divider().padding(.leading, DesignTokens.cardPadding) }
                        }
                    }
                }
            }
        }
    }
}

private extension Array where Element == HistoryMonth {
    var newestFirst: [HistoryMonth] { sorted { $0.id > $1.id } }
}

struct MonthlyHistoryView: View {
    @Environment(TokenMonitorStore.self) private var store

    var body: some View {
        let months = (store.currentHistory.monthly ?? []).newestFirst
        let maximum = UsageRowPresentation.maximum(months.map(\.tokens))
        PageList {
            ForEach(months) { HistoryRow(month: $0, maximum: maximum) }
        }
        .overlay {
            if months.isEmpty { ContentUnavailableView("No Usage Yet", systemImage: "calendar") }
        }
        .refreshable { await store.refresh() }
        .navigationTitle("Monthly history")
        .navigationBarTitleDisplayMode(.inline)
    }
}

struct DailyBreakdownView: View {
    @Environment(TokenMonitorStore.self) private var store
    let range: TrendRange
    let metric: UsageMetric

    var body: some View {
        let days = range.days(in: store.currentHistory).sorted { $0.id > $1.id }
        let maximum = UsageRowPresentation.maximum(days.map { metric == .cost ? $0.cost : $0.tokens })
        PageList {
            Section {
                ForEach(days) { day in
                    HistoryRow(day: day, metric: metric, maximum: maximum)
                }
            } header: {
                Text(range.label)
            }
        }
        .overlay {
            if days.isEmpty { ContentUnavailableView("No Usage Yet", systemImage: "calendar") }
        }
        .refreshable { await store.refresh() }
        .navigationTitle("Daily breakdown")
        .navigationBarTitleDisplayMode(.inline)
    }
}

private struct HistoryRow: View {
    @Environment(AppPreferences.self) private var preferences
    @Environment(\.locale) private var locale
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let date: Date?
    let format: Date.FormatStyle
    let metric: UsageMetric
    let tokens: Double?
    let cost: Double?
    let unpriced: Double?
    let activeTime: Double?
    let maximum: Double

    init(month: HistoryMonth, maximum: Double) {
        metric = .tokens
        date = month.localDateValue
        format = .dateTime.month(.wide).year()
        tokens = month.tokens
        cost = month.cost
        unpriced = month.unpricedTokens
        activeTime = month.activeTimeMs
        self.maximum = maximum
    }

    init(day: HistoryDay, metric: UsageMetric, maximum: Double) {
        self.metric = metric
        date = day.localDateValue
        format = .dateTime.year().month(.abbreviated).day()
        tokens = day.tokens
        cost = day.cost
        unpriced = day.unpricedTokens
        activeTime = day.activeTimeMs
        self.maximum = maximum
    }

    var body: some View {
        let stacked = dynamicTypeSize > .xLarge
        let layout = stacked
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 6))
            : AnyLayout(HStackLayout(alignment: .top, spacing: 12))
        VStack(alignment: .leading, spacing: 8) {
            layout {
                VStack(alignment: .leading, spacing: 3) {
                    Text(date?.formatted(format.locale(locale)) ?? "—").font(DesignTokens.rowTitle)
                    if let activeTime {
                        Text(MetricFormatter.duration(milliseconds: activeTime, locale: locale))
                            .font(.caption).foregroundStyle(.secondary)
                    }
                }
                if !stacked { Spacer(minLength: 0) }
                VStack(alignment: stacked ? .leading : .trailing, spacing: 3) {
                    let count = Text(tokens.map(MetricFormatter.exactTokens) ?? "—")
                    let price = Text(amount()).accessibilityLabel(Text(amount(spokenIn: locale)))
                    if metric == .cost {
                        price.font(DesignTokens.rowValue)
                        count.font(.caption).foregroundStyle(.secondary)
                    } else {
                        count.font(DesignTokens.rowValue)
                        price.font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
            .monospacedDigit()
            if metric == .tokens || (unpriced ?? 0) <= 0 || (cost ?? 0) > 0 {
                UsageMeter(value: metric == .cost ? cost : tokens, maximum: maximum, color: DesignTokens.usage)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private func amount(spokenIn locale: Locale? = nil) -> String {
        MetricFormatter.historyCostFromUSD(cost, unpricedTokens: unpriced, currency: preferences.currency, spokenIn: locale)
    }
}
