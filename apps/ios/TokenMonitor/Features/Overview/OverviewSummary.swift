import SwiftUI

/// The page's one headline: the period's total, what it cost and which tools it
/// came from. It sits on the canvas so the number, not a box, carries the weight.
struct OverviewSummary: View {
    @Environment(AppPreferences.self) private var preferences
    @Environment(TokenMonitorStore.self) private var store
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.locale) private var locale
    @ScaledMetric(relativeTo: .largeTitle) private var totalSize = 46.0
    @State private var showsCacheNote = false

    private var period: UsagePeriod { store.currentPeriod }

    var body: some View {
        @Bindable var store = store
        VStack(alignment: .leading, spacing: 20) {
            VStack(alignment: .leading, spacing: 2) {
                PeriodVariantMenu(selection: $store.selectedPeriod)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(.secondary)
                total
                HStack(spacing: 8) {
                    cost
                    if preferences.showsLiveTokenRate {
                        Spacer(minLength: 0)
                        LiveSpeedLabel()
                    }
                    if store.stats?.allSourcesStale == true {
                        Label("Usage data is stale", systemImage: "clock.badge.exclamationmark")
                            .font(.caption)
                            .foregroundStyle(DesignTokens.warning)
                    }
                }
            }
            composition
            metrics
        }
        .padding(.horizontal, 4)
        .onChange(of: store.selectedPeriod) {
            showsCacheNote = false
        }
    }

    private var total: some View {
        Text(period.totalTokens.map(MetricFormatter.exactTokens) ?? "—")
            .font(.system(size: totalSize, weight: .semibold))
            .monospacedDigit()
            .kerning(-0.5)
            .lineLimit(1)
            .minimumScaleFactor(0.4)
            .contentTransition(reduceMotion ? .identity : .numericText(value: period.totalTokens ?? 0))
            .animation(reduceMotion ? nil : .snappy(duration: 0.3), value: period.totalTokens)
            .accessibilityLabel("Total tokens")
            .accessibilityValue(period.totalTokens.map(MetricFormatter.exactTokens) ?? String(localized: "No data", locale: locale))
    }

    private var cost: some View {
        Text(period.costUsd.map {
            MetricFormatter.currencyFromUSD($0, currency: preferences.currency) + ((period.unpricedTokens ?? 0) > 0 ? " + ?" : "")
        } ?? "—")
            .font(.title3)
            .foregroundStyle(.secondary)
            .monospacedDigit()
            .lineLimit(1)
            .minimumScaleFactor(0.6)
            .accessibilityLabel("Total cost")
            .accessibilityValue(period.costUsd.map {
                MetricFormatter.currencyFromUSD($0, currency: preferences.currency)
            } ?? String(localized: "No data", locale: locale))
    }

    /// Which tools the total came from.
    @ViewBuilder private var composition: some View {
        if let clients = period.clients, period.totalTokens != nil {
            let composition = UsageComposition.make(bars: [], metric: .tokens, period: clients)
            let shares = composition.shares(of: clients, total: period.totalTokens)
            if !composition.isEmpty {
                VStack(alignment: .leading, spacing: 12) {
                    CompositionBar(shares, of: composition)
                    UsageLegend(composition: composition, shares: shares, format: MetricFormatter.tokens)
                }
            }
        }
    }

    /// Rates the period does not have are left out rather than dashed.
    @ViewBuilder private var metrics: some View {
        let messages = store.currentHistory.messageCount(for: store.selectedPeriod)
        let speed = period.averageOutputTokensPerSecond
        if period.cacheHitPercent != nil || messages != nil || speed != nil {
            let layout = dynamicTypeSize.isAccessibilitySize
                ? AnyLayout(VStackLayout(alignment: .leading, spacing: 14))
                : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 10))
            Divider()
            layout {
                if period.cacheHitPercent != nil { cacheHitRate }
                if let messages {
                    MetricCell(title: "Messages", value: MetricFormatter.tokens(messages),
                               accessibleValue: MetricFormatter.exactTokens(messages))
                }
                if let speed {
                    MetricCell(title: "Average speed", value: speed.formatted(.number.precision(.fractionLength(0...1))) + " tok/s")
                        .accessibilityHint("Average output speed for requests with reported timing in the selected period.")
                }
            }
        }
    }

    @ViewBuilder private var cacheHitRate: some View {
        let cell = MetricCell(title: "Cache hit rate", value: period.cacheHitPercent.map(MetricFormatter.percent))
        if period.cacheHitUsesPartialData {
            Button { showsCacheNote = true } label: {
                cell.overlay(alignment: .topTrailing) {
                    Image(systemName: "info.circle").font(.caption2).foregroundStyle(.secondary)
                }
            }
            .buttonStyle(.plain)
            .accessibilityHint("Cache hit rate uses classified data only.")
            .popover(isPresented: $showsCacheNote) {
                Text("Cache hit rate uses classified data only.")
                    .font(.footnote)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(16)
                    .frame(idealWidth: 260, maxWidth: 280, alignment: .leading)
                    .presentationCompactAdaptation(.popover)
            }
        } else {
            cell
        }
    }
}
