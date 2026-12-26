import SwiftUI

struct TodayUsageCard: View {
    @Environment(TokenMonitorStore.self) private var store
    @Environment(AppPreferences.self) private var preferences
    @Environment(\.locale) private var locale
    @Environment(\.dynamicTypeSize) private var typeSize
    let running: Int

    var body: some View {
        let period = store.displayPeriod(.today)
        let stacked = typeSize > .xLarge
        let layout = stacked
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 12))
            : AnyLayout(HStackLayout(alignment: .top, spacing: 10))
        SurfaceCard {
            VStack(alignment: .leading, spacing: 14) {
                layout {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Today’s tokens").foregroundStyle(.secondary)
                        Text(verbatim: period.totalTokens.map(MetricFormatter.exactTokens) ?? "—")
                            .font(.title.weight(.semibold))
                            .lineLimit(1)
                            .minimumScaleFactor(0.65)
                            .fixedSize(horizontal: false, vertical: true)
                        Text(verbatim: MetricFormatter.historyCostFromUSD(period.costUsd,
                            unpricedTokens: period.unpricedTokens, currency: preferences.currency))
                            .foregroundStyle(.secondary)
                            .accessibilityLabel("Total cost")
                            .accessibilityValue(MetricFormatter.historyCostFromUSD(period.costUsd,
                                unpricedTokens: period.unpricedTokens, currency: preferences.currency, spokenIn: locale))
                    }
                    .font(.subheadline)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    if store.stats?.allSourcesStale == true {
                        Label("Usage data is stale", systemImage: "clock.badge.exclamationmark")
                            .font(.caption)
                            .foregroundStyle(DesignTokens.warning)
                    } else if store.phase == .live {
                        VStack(alignment: stacked ? .leading : .trailing, spacing: 5) {
                            if running > 0 {
                                HStack(spacing: 5) {
                                    Circle().fill(DesignTokens.running).frame(width: 6, height: 6)
                                    Text("\(running) running").foregroundStyle(.secondary).font(.caption)
                                }
                            }
                            if preferences.showsLiveTokenRate {
                                LiveSpeedLabel(showsTrend: true)
                            }
                        }
                        .fixedSize(horizontal: !stacked, vertical: true)
                    }
                }
                if let components = period.components {
                    TokenComposition(components: components)
                }
                UsageSummaryMetrics(key: .today, period: period)
            }
            .monospacedDigit()
        }
    }
}

private struct TokenComposition: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    let components: UsagePeriod.Components

    var body: some View {
        let parts: [(title: LocalizedStringKey, value: Double, color: Color)] = [
            ("Input", components.input, .blue),
            ("Cache read", components.read, .cyan),
            ("Cache write", components.write, .purple),
            ("Output", components.output, .orange),
            ("Unclassified", components.unclassified, .gray)
        ].filter { $0.1 > 0 }
        let columns = typeSize.isAccessibilitySize ? 1 : (typeSize > .xLarge || parts.count > 4 ? 2 : parts.count)
        VStack(spacing: 9) {
            CompositionBar(segments: parts.map { .init(value: $0.value, color: $0.color) }, height: 6)
            Grid(alignment: .leading, horizontalSpacing: 5, verticalSpacing: 9) {
                ForEach(Array(stride(from: 0, to: parts.count, by: columns)), id: \.self) { start in
                    GridRow(alignment: .bottom) {
                        ForEach(start..<min(start + columns, parts.count), id: \.self) { index in
                            let part = parts[index]
                            VStack(alignment: .leading, spacing: 3) {
                                HStack(spacing: 4) {
                                    Circle().fill(part.color).frame(width: 6, height: 6)
                                    Text(part.title).font(.caption).foregroundStyle(.secondary)
                                }
                                Text(verbatim: MetricFormatter.tokens(part.value))
                                    .font(.subheadline.weight(.semibold))
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .minimumScaleFactor(0.8)
                            .accessibilityElement(children: .ignore)
                            .accessibilityLabel(Text(part.title))
                            .accessibilityValue(MetricFormatter.exactTokens(part.value))
                        }
                    }
                }
            }
        }
    }
}
