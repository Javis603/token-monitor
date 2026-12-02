import SwiftUI

/// Like the desktop dashboard, device and date filters do not change current Hub account quotas.
struct DashboardQuotas: View {
    let snapshot: DashboardSnapshot
    var panelHeight: CGFloat? = nil
    @Environment(TokenMonitorStore.self) private var store
    @Environment(AppPreferences.self) private var preferences
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.locale) private var locale

    var body: some View {
        let accounts = sortedAccounts
        let height = dynamicTypeSize.isAccessibilitySize ? nil : panelHeight
        SurfaceCard {
            VStack(alignment: .leading, spacing: 10) {
                NavigationLink {
                    LimitsView()
                } label: {
                    HStack {
                        Text(snapshot.deviceID == nil ? LocalizedStringKey("Limits") : LocalizedStringKey("Hub quotas"))
                            .font(.headline)
                            .accessibilityAddTraits(.isHeader)
                        Spacer()
                        Text("Remaining").font(.caption).foregroundStyle(.secondary)
                        Image(systemName: "chevron.right").font(.caption).foregroundStyle(.secondary)
                    }
                    .frame(minHeight: DesignTokens.controlHeight)
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                if accounts.isEmpty {
                    Text("No limit data from this Hub")
                        .font(.subheadline).foregroundStyle(.secondary)
                } else {
                    let counts = Dictionary(grouping: accounts, by: \.normalizedProviderID).mapValues(\.count)
                    if height != nil {
                        ScrollView {
                            LazyVStack(alignment: .leading, spacing: 10) {
                                accountPreview(accounts, counts: counts, maxRows: nil)
                            }
                        }
                        .scrollBounceBehavior(.basedOnSize)
                    } else {
                        accountPreview(accounts, counts: counts, maxRows: 8)
                    }
                }
            }
            // Size the material along with the content, including the card's own insets.
            .frame(height: height.map { max(0, $0 - 2 * DesignTokens.cardPadding) }, alignment: .topLeading)
        }
    }

    /// Limit the inline preview; the fixed-height desktop-style panel scrolls all accounts.
    private func accountPreview(_ accounts: [LimitProvider], counts: [String: Int], maxRows: Int?) -> some View {
        var budget = maxRows ?? .max
        let preview: [(account: LimitProvider, windows: [LimitWindow])] = accounts.compactMap { account in
            guard budget > 0 else { return nil }
            let windows = Array(dashboardWindows(account).prefix(budget))
            budget -= max(1, windows.count)
            return (account, windows)
        }
        return ForEach(Array(preview.enumerated()), id: \.element.account.id) { index, item in
            if index > 0 { Divider() }
            VStack(alignment: .leading, spacing: 6) {
                accountHeader(item.account, multiple: (counts[item.account.normalizedProviderID] ?? 0) > 1)
                ForEach(Array(item.windows.enumerated()), id: \.offset) { _, window in
                    DashboardQuotaWindow(provider: item.account, window: window)
                }
                if item.windows.isEmpty {
                    Text("No quota windows available").font(.caption).foregroundStyle(.secondary)
                }
            }
        }
    }

    /// The Hub may return MiMo plan counters alongside the wallet instead of a separate billing row.
    private func dashboardWindows(_ account: LimitProvider) -> [LimitWindow] {
        let windows = account.displayWindows
        guard account.normalizedProviderID == "mimo", let balance = account.balance else { return windows }
        let expired = balance.planStatus == "expired"
        let hasPlan = windows.contains { $0.kind == "billing" && !$0.isCredits }
        guard expired || (!hasPlan && (balance.planUsed != nil || balance.planLimit != nil || balance.planPercent != nil)) else {
            return windows
        }
        let fraction = balance.planPercent ?? balance.planUsed.flatMap { used in
            balance.planLimit.flatMap { $0 > 0 ? 100 * used / $0 : nil }
        }
        let plan = LimitWindow(kind: "billing", metric: nil, label: "Token Plan",
                               usedPercent: expired ? nil : fraction, resetsAt: nil, resetDescription: nil,
                               detail: expired ? String(localized: "Expired") : nil, currency: nil, showMeter: !expired)
        return [plan] + windows.filter { $0.kind != "billing" || $0.isCredits }
    }

    private var sortedAccounts: [LimitProvider] {
        guard let stats = store.stats else { return [] }
        if !preferences.limitProviderOrder.isEmpty {
            return stats.orderedLimits(order: preferences.limitProviderOrder, hidden: preferences.hiddenLimitProviders)
        }
        return stats.sortedLimits.filter { !preferences.hiddenLimitProviders.contains($0.normalizedProviderID) }
    }

    private func accountHeader(_ provider: LimitProvider, multiple: Bool) -> some View {
        let name = multiple ? provider.accountTitle(maskingEmails: preferences.masksAccountEmails) :
            ProviderPresentation.displayName(for: provider.provider)
        let layout = dynamicTypeSize.isAccessibilitySize ?
            AnyLayout(VStackLayout(alignment: .leading, spacing: 3)) : AnyLayout(HStackLayout(spacing: 6))
        return layout {
            HStack(spacing: 6) {
                ProviderMark(provider: provider.provider, size: 16)
                Text(verbatim: name).privacySensitive().fontWeight(.medium)
                if let count = provider.resetCredits?.visibleCount {
                    Label("\(count)", systemImage: "arrow.clockwise").font(.caption)
                        .accessibilityLabel(MetricFormatter.resetCount(count, locale: locale))
                }
            }
            if !dynamicTypeSize.isAccessibilitySize { Spacer(minLength: 2) }
            Group {
                switch provider.planCell {
                case .plan(let plan) where !plan.contains("@"): Text(verbatim: plan)
                case .status(let key): Text(LocalizedStringKey(key))
                default: EmptyView()
                }
            }
            .font(.caption).foregroundStyle(.secondary)
        }
        .font(.subheadline)
        .accessibilityElement(children: .combine)
    }
}

private struct DashboardQuotaWindow: View {
    let provider: LimitProvider
    let window: LimitWindow

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.locale) private var locale

    var body: some View {
        let layout = dynamicTypeSize.isAccessibilitySize ?
            AnyLayout(VStackLayout(alignment: .leading, spacing: 4)) : AnyLayout(HStackLayout(spacing: 6))
        layout {
            Text(verbatim: window.displayLabel(providerID: provider.provider))
                .frame(maxWidth: .infinity, alignment: .leading)
            if let date = Date.hubTimestamp(from: window.resetsAt) {
                TimelineView(.periodic(from: .now, by: 60)) { tick in
                    Text(verbatim: MetricFormatter.limitCountdown(to: date, now: tick.date, locale: locale))
                }
                .foregroundStyle(.secondary)
            }
            if window.showMeter != false, let remaining = provider.remainingPercent(for: window) {
                UsageMeter(value: remaining, maximum: 100, color: ProviderPresentation.color(for: provider.provider))
                    .frame(maxWidth: dynamicTypeSize.isAccessibilitySize ? .infinity : 64)
            }
            Text(verbatim: reading)
                .fontWeight(.medium)
        }
        .font(.caption.monospacedDigit())
        .accessibilityElement(children: .combine)
    }

    private var reading: String {
        let code = window.currency ?? provider.balance?.currency ?? "USD"
        if window.detail?.lowercased() == "unlimited" { return window.detail ?? "—" }
        if window.isCredits {
            return (window.remaining ?? provider.balance?.amount).map { MetricFormatter.currency($0, code: code) }
                ?? window.detail ?? "—"
        }
        if window.metric == "spend", let used = window.used {
            return MetricFormatter.currency(used, code: code)
        }
        if let percent = window.effectiveRemainingPercent {
            return MetricFormatter.percent(percent)
        }
        if let remaining = window.remaining {
            return remaining.formatted(.number.precision(.fractionLength(0...2)))
        }
        return window.detail ?? "—"
    }
}
