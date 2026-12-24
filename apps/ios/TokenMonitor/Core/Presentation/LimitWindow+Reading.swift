import Foundation

nonisolated extension LimitProvider {
    /// The window's leading value: a share left, or money for balances and spend.
    func headline(for window: LimitWindow) -> String? {
        let percent = remainingPercent(for: window).map (MetricFormatter.remaining)
        if ["commandcode", "zed"].contains(normalizedProviderID), window.kind == "billing",
           window.showMeter != false, let percent { return percent }
        let currency = window.currency ?? balance?.currency ?? "USD"
        if window.isCredits {
            return (window.remaining ?? balance?.amount).map { MetricFormatter.currency($0, code: currency) }
        }
        if window.metric == "spend", let used = window.used { return MetricFormatter.currency(used, code: currency) }
        return percent ?? (window.remaining ?? window.used)?.formatted(.number.precision(.fractionLength(0...2)))
    }

    /// Percentage drawn by the window's meter; nil when it has none.
    func meterPercent(for window: LimitWindow) -> Double? {
        window.showMeter == false ? nil : remainingPercent(for: window)
    }

    /// Windows for a summary, in card order: every one, or the tightest few.
    func summaryWindows(limit: Int) -> [LimitWindow] {
        let windows = LimitWindowSection.make(provider: self, windows: displayWindows).flatMap { section in
            section.rows.joined().map { window -> LimitWindow in
                guard let title = section.title else { return window }
                var named = window
                named.label = "\(title) \(window.displayLabel(providerID: provider))"
                return named
            }
        }
        guard windows.count > limit else { return windows }
        let tightest = windows.indices
            .sorted { (meterPercent(for: windows[$0]) ?? 101, $0) < (meterPercent(for: windows[$1]) ?? 101, $1) }
            .prefix(limit)
        return tightest.sorted().map { windows[$0] }
    }

    /// The line under an account's name, or nil when the Hub sent no timestamp.
    func freshness(now: Date) -> String? {
        guard showsFreshnessLine else { return nil }
        let stale = stale == true
        return Date.hubTimestamp(from: updatedAt)?.quotaFreshness(stale: stale, now: now) ?? (stale ? "Stale" : nil)
    }
}

nonisolated extension LimitWindow {
    /// Longer windows recede behind the one that runs out first, as on desktop.
    var meterTone: Double { ["session", "daily"].contains(kind) ? 0.95 : 0.68 }
}
