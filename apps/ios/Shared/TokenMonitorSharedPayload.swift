import Foundation

nonisolated struct TokenMonitorSharedPayload: Codable, Equatable, Sendable {
    var snapshotOwner: Data?
    var snapshot: Snapshot?
    var preferences: Preferences = .default

    struct Snapshot: Codable, Equatable, Sendable {
        let updatedAt: Date
        let today: Usage
        let month: Usage
        let allTime: Usage
        let limits: [Limit]
        let activity: [Day]
        /// Hub frame calendar day, independent of device freshness. Empty means unknown.
        var todayDate: String = ""
        var sourceStale = false
        // Live Activity uses the in-memory snapshot. Never serialize sessions to the widget cache.
        private enum CodingKeys: String, CodingKey {
            case updatedAt, today, month, allTime, limits, activity, todayDate, sourceStale
        }

        var agents: TokenMonitorActivityAttributes.ContentState.Agents? = nil

        func visibleLimits(for preferences: Preferences) -> [Limit] {
            let hidden = Set(preferences.hiddenLimitProviders)
            let order = preferences.limitProviderOrder
            // The stored rows already have catalog and intra-account order.
            return limits.filter { !hidden.contains($0.providerID) }.sorted {
                (order.firstIndex(of: $0.providerID) ?? .max) < (order.firstIndex(of: $1.providerID) ?? .max)
            }
        }

        func usage(for period: String) -> Usage {
            switch period {
            case "month":
                month
            case "allTime":
                allTime
            default:
                today
            }
        }
    }

    struct Usage: Codable, Equatable, Sendable {
        let tokens: Double?
        let cost: Double?
        let cacheHitPercent: Double?
        let outputTokens: Double?
        let tools: [Breakdown]
        let models: [Breakdown]
        var unpricedTokens: Double?
        var outputTokensPerSecond: Double?

        static let empty = Usage(tokens: nil, cost: nil, cacheHitPercent: nil, outputTokens: nil, tools: [], models: [])
    }

    struct Breakdown: Codable, Equatable, Identifiable, Sendable {
        let id: String
        let value: Double
    }

    struct Limit: Codable, Equatable, Identifiable, Sendable {
        let id: String
        let providerID: String
        let planLabel: String?
        let updatedAt: Date?
        let windows: [LimitWindow]
        var sourceStale = false
        /// Pre-masked by the app; never a raw email or credential.
        var maskedAccountLabel: String? = nil
    }

    struct LimitWindow: Codable, Equatable, Identifiable, Sendable {
        let id: String
        let label: String
        let remainingPercent: Double?
        let amount: Double?
        let currency: String?
        let resetAt: Date?
    }

    struct Day: Codable, Equatable, Identifiable, Sendable {
        let date: String
        let tokens: Double

        var id: String { date }
    }

    struct Preferences: Codable, Equatable, Sendable {
        var widgetContent = "overview"
        var widgetPeriod = "today"
        var widgetProviderID: String?
        var widgetShowsCost = true
        var widgetShowsUpdateTime = true
        var widgetTextContrast = "recommended"
        var widgetLimitLayout = "columns"
        var widgetShowsResetTime = true
        var widgetActivityLayout = "chart"
        var liveActivityEnabled = false
        var showSessionNames = false
        var currencyCode = "USD"
        var languageCode = "auto"
        var limitProviderOrder: [String] = []
        var hiddenLimitProviders: [String] = []

        static let `default` = Preferences()
    }
}
