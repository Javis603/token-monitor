import SwiftUI

// Shared Live Activity rendering, compiled into the app (Settings customizer)
// and the widget extension so both surfaces draw identical pixels. Every view
// is a pure function of `ActivityContext` — the pushed data plus the device's
// own layout — and never reads user defaults or the network itself.
//
// The surfaces speak the app's and desktop's language: monochrome marks, names
// and readings; vendor colour only on rings and meters; "99% left" and
// "Reset 1h 52m" exactly as the Limits screen writes them.

typealias ActivityState = TokenMonitorActivityAttributes.ContentState
typealias ActivitySource = LiveActivityLayout.Source

struct ActivityContext {
    let state: ActivityState
    let layout: LiveActivityLayout
    let currencyCode: String
    let locale: Locale
    let isStale: Bool
    /// Pinned at construction so one render computes every countdown against
    /// the same instant.
    let now: Date

    init(
        state: ActivityState,
        layout: LiveActivityLayout,
        currencyCode: String = "USD",
        languageCode: String = "auto",
        isStale: Bool,
        now: Date = .now
    ) {
        self.state = state
        self.layout = Self.resolvedLayout(layout, state: state, isStale: isStale, now: now)
        self.currencyCode = currencyCode
        self.locale = Self.locale(for: languageCode)
        self.isStale = isStale
        self.now = now
    }

    init(state: ActivityState, preferences: TokenMonitorSharedPayload.Preferences, isStale: Bool, now: Date = .now) {
        self.init(
            state: state,
            layout: preferences.liveLayout,
            currencyCode: preferences.currencyCode ?? "USD",
            languageCode: preferences.languageCode ?? "auto",
            isStale: isStale,
            now: now
        )
    }

    private init(state: ActivityState, layout: LiveActivityLayout, currencyCode: String,
                 locale: Locale, isStale: Bool, now: Date) {
        self.state = state
        self.layout = layout
        self.currencyCode = currencyCode
        self.locale = locale
        self.isStale = isStale
        self.now = now
    }

    static func locale(for languageCode: String) -> Locale {
        switch languageCode {
        case "en": Locale(identifier: "en")
        case "zh-TW": Locale(identifier: "zh-Hant")
        case "zh-CN": Locale(identifier: "zh-Hans")
        case "ja": Locale(identifier: "ja")
        case "ko": Locale(identifier: "ko")
        default: .autoupdatingCurrent
        }
    }

    /// Mirrors macOS notch automaticSummary: live work, critical quota, today's usage.
    static func resolvedLayout(_ saved: LiveActivityLayout, state: ActivityState,
                               isStale: Bool, now: Date) -> LiveActivityLayout {
        guard saved.mode == .automatic else { return saved }
        var result = LiveActivityLayout()
        result.mode = .custom
        let fresh = !isStale && state.sourceStale != true
            && state.updatedAt <= now && now.timeIntervalSince(state.updatedAt) < 900
        if fresh && state.agents.incomplete != true && (state.agents.running > 0 || (state.agents.waiting ?? 0) > 0) {
            result.compactLeading = .init(style: .agentIcons)
            result.compactTrailing = .init(style: .activity)
            result.minimal = .providerIcon
            result.minimalSource = .init(providerID: state.agents.clients.first)
            result.expanded = .usage
            result.lockScreen = .overview
        } else if let alert = state.quotas.filter({ quota in
            quota.stale != true && quota.updatedAt.map {
                $0 <= now && now.timeIntervalSince($0) < 900
            } == true
        }).flatMap({ quota in
            quota.windows.compactMap { window -> (ActivityState.Quota, ActivityState.Window, Double)? in
                guard let percent = window.remainingPercent, percent.isFinite,
                      percent <= 10, window.creditsAmount == nil else { return nil }
                return (quota, window, percent)
            }
        }).min(by: { $0.2 < $1.2 }) {
            var source = ActivitySource(providerID: alert.0.providerID, accountKey: alert.0.selectionKey,
                window: ActivitySource.Window(rawValue: alert.1.kind ?? "") ?? .primary)
            source.windowLabel = alert.1.label
            result.compactLeading = .init(style: .ring, source: source)
            result.compactTrailing = .init(style: .percent, source: source)
            result.minimal = .ring
            result.minimalSource = source
            result.expanded = .quota
            result.expandedSource = source
            result.lockScreen = .quota
            result.lockScreenSource = source
        } else {
            result.compactLeading = .init(style: .appIcon)
            result.compactTrailing = .init(style: .tokens)
            result.minimal = .appIcon
            result.minimalSource = .init()
            result.expanded = .usage
            result.lockScreen = .overview
        }
        return result
    }

    func with(_ change: (inout LiveActivityLayout) -> Void) -> ActivityContext {
        var layout = layout
        change(&layout)
        return ActivityContext(state: state, layout: layout, currencyCode: currencyCode,
                               locale: locale, isStale: isStale, now: now)
    }

    // MARK: Resolving sources

    /// One quota window from one record, as a source resolves it.
    struct Reading {
        let quota: ActivityState.Quota
        let window: ActivityState.Window
        let value: ActivitySource.Value
    }

    /// The desktop composer's window presets: primary prefers session, then
    /// daily, weekly and billing; secondary is the next metered window.
    static func window(in quota: ActivityState.Quota, _ selector: ActivitySource.Window) -> ActivityState.Window? {
        func kind(_ kind: String) -> ActivityState.Window? { quota.windows.first { $0.kind == kind } }
        let primary = kind("session") ?? kind("daily") ?? kind("weekly") ?? kind("billing") ?? quota.windows.first
        switch selector {
        case .primary: return primary
        case .secondary: return primary.flatMap { primary in quota.windows.first { $0 != primary } }
        case .session, .daily, .weekly, .billing: return kind(selector.rawValue)
        }
    }

    /// The provider a source points at: a named one, the most recently used
    /// tool, or nil for the lowest remaining across everything.
    func providerID(for source: ActivitySource) -> String? {
        source.providerID ?? (source.automatic == .recent ? state.recent?.client : nil)
    }

    /// Records are already ranked most constrained first, so the first match
    /// with the lowest remaining wins ties in the Hub's order.
    func reading(_ source: ActivitySource) -> Reading? {
        func selectedWindow(_ quota: ActivityState.Quota) -> ActivityState.Window? {
            if let label = source.windowLabel { return quota.windows.first { $0.label == label } }
            return Self.window(in: quota, source.window)
        }
        if source.providerID == nil, source.automatic == .recent, state.agents.incomplete == true, state.recent == nil { return nil }
        var candidates = state.quotas
        if let id = providerID(for: source) {
            let matches = candidates.filter { $0.providerID == id }
            // A recent tool without quota falls back to everything; a named
            // provider never silently becomes another one.
            if !matches.isEmpty || source.providerID != nil { candidates = matches }
        }
        if let key = source.accountKey {
            candidates = candidates.filter { $0.selectionKey == key || $0.accountKey == key }
        }
        // A stale low balance must not outrank a healthy reading. Named
        // stale accounts remain selectable and are labelled at their source.
        candidates = candidates.filter { selectedWindow($0) != nil }
        let healthy = candidates.filter { !quotaIsStale($0) }
        if !healthy.isEmpty { candidates = healthy }
        var best: (reading: Reading, remaining: Double)?
        for quota in candidates {
            guard let window = selectedWindow(quota) else { continue }
            let remaining = window.remainingPercent ?? .infinity
            if best == nil || remaining < best!.remaining {
                best = (Reading(quota: quota, window: window, value: source.value), remaining)
            }
        }
        return best?.reading
    }

    func quotaIsStale(_ quota: ActivityState.Quota) -> Bool {
        guard quota.stale != true, let updatedAt = quota.updatedAt,
              updatedAt <= now else { return true }
        return now.timeIntervalSince(updatedAt) >= 900
    }

    func sourceIsStale(_ source: ActivitySource?) -> Bool {
        isStale || source.flatMap { reading($0) }.map { quotaIsStale($0.quota) } == true
    }

    /// The selected window first, then the record's other windows.
    func windows(for reading: Reading) -> [ActivityState.Window] {
        [reading.window] + reading.quota.windows.filter { $0 != reading.window }
    }

    func usage(_ source: ActivitySource) -> ActivityState.PeriodUsage {
        if source.scope == .recent {
            guard let recent = state.recent else { return .init() }
            return source.period == .month ? recent.month : recent.today
        }
        return source.period == .month ? state.usage.month : state.usage.today
    }

    func tokensTitle(_ source: ActivitySource) -> LocalizedStringKey {
        source.period == .month ? "Tokens this month" : "Tokens today"
    }

    // MARK: Readings

    /// Remaining or used, 0…1, as the source asks.
    func fraction(_ window: ActivityState.Window?, _ value: ActivitySource.Value = .remaining) -> Double? {
        guard let remaining = window?.remainingPercent, remaining.isFinite else { return nil }
        let left = min(100, max(0, remaining)) / 100
        return value == .used ? 1 - left : left
    }

    func fraction(_ reading: Reading?) -> Double? {
        reading.flatMap { fraction($0.window, $0.value) }
    }

    /// "99%" — or the balance for credits windows.
    func percentText(_ window: ActivityState.Window?, _ value: ActivitySource.Value = .remaining) -> String {
        guard let window else { return "—" }
        if let amount = window.creditsAmount { return moneyText(amount, window) }
        guard let fraction = fraction(window, value) else { return "—" }
        return "\(Int((fraction * 100).rounded()))%"
    }

    /// "99% left" / "1% used", the Limits screen's reading — or the balance for credits windows.
    func valueText(_ window: ActivityState.Window?, _ value: ActivitySource.Value = .remaining) -> String {
        guard let window else { return "—" }
        if window.creditsAmount != nil { return percentText(window, value) }
        guard fraction(window, value) != nil else { return "—" }
        let percent = percentText(window, value)
        return localizedReading(value == .used ? "%@ used" : "%@ left", percent)
    }

    /// Quota money stays in the provider's currency, as on every other surface.
    private func moneyText(_ amount: Double, _ window: ActivityState.Window) -> String {
        let currency = window.creditsCurrency ?? "USD"
        return WidgetPresentation.currency(amount, sourceCode: currency, displayCode: currency, locale: locale, compact: true)
    }

    func resetText(_ window: ActivityState.Window?) -> String? {
        window?.resetsAt.map { ResetCountdown.text(to: $0, now: now, locale: locale) }
    }

    func resetLabel(_ text: String) -> String {
        localizedReading("Reset %@", text)
    }

    private func localizedReading(_ key: String, _ value: String) -> String {
        let language = ResetCountdown.language(for: locale)
        let bundle = Bundle.main.url(forResource: language, withExtension: "lproj").flatMap(Bundle.init(url:))
        let format = bundle?.localizedString(forKey: key, value: key, table: nil) ?? key
        return String(format: format, locale: locale, value)
    }

    func exactTokensText(_ usage: ActivityState.PeriodUsage) -> String {
        guard let tokens = usage.tokens, tokens.isFinite, tokens >= 0 else { return "—" }
        return tokens.formatted(.number.precision(.fractionLength(0)).locale(locale))
    }

    func compactTokensText(_ usage: ActivityState.PeriodUsage) -> String {
        WidgetPresentation.tokens(usage.tokens ?? .nan, locale: locale)
    }

    func costText(_ usage: ActivityState.PeriodUsage, compact: Bool = false) -> String {
        guard let cost = usage.costUSD else { return "—" }
        return WidgetPresentation.usageCost(cost, unpricedTokens: usage.unpricedTokens, displayCode: currencyCode, locale: locale, compact: compact)
    }

    func speedText(_ source: ActivitySource) -> String? {
        let usage = source.period == .month ? state.usage.month : state.usage.today
        guard let speed = usage.outputTPS, speed.isFinite, speed > 0 else { return nil }
        return speed.formatted(.number.precision(.fractionLength(0)).locale(locale))
    }

    /// Distinct providers in ranked order, for multi-provider layouts. Records
    /// without a window (a signed-out account) have nothing to show and are skipped.
    func distinctQuotas(limit: Int, leading: ActivityState.Quota? = nil) -> [ActivityState.Quota] {
        var result: [ActivityState.Quota] = leading.map { [$0] } ?? []
        for quota in state.quotas where result.count < limit && !quota.windows.isEmpty
            && !result.contains(where: { $0.providerID == quota.providerID }) {
            result.append(quota)
        }
        return result
    }
}
