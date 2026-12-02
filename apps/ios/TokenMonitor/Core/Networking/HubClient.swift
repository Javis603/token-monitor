import Foundation

nonisolated protocol HubDataClient: Sendable {
    func fetchStats(configuration: HubConfiguration) async throws -> HubStats
    func fetchHistory(configuration: HubConfiguration) async throws -> UsageHistory
    func fetchDashboardDevices(configuration: HubConfiguration) async throws -> [DashboardHistorySource]
    func fetchDashboardRange(deviceID: String, selection: String, dates: ClosedRange<String>, revision: String,
                             configuration: HubConfiguration) async throws -> UsagePeriod?
    func fetchModelAliases(configuration: HubConfiguration) async throws -> ModelAliasDocument?
    func fetchSubscriptions(configuration: HubConfiguration) async throws -> SubscriptionDocument?
    func statsStream(configuration: HubConfiguration) async -> AsyncThrowingStream<HubStats, any Error>
}

extension HubDataClient {
    func fetchDashboardDevices(configuration: HubConfiguration) async throws -> [DashboardHistorySource] { [] }
    func fetchDashboardRange(deviceID: String, selection: String, dates: ClosedRange<String>, revision: String,
                             configuration: HubConfiguration) async throws -> UsagePeriod? { nil }
    func fetchModelAliases(configuration: HubConfiguration) async throws -> ModelAliasDocument? { nil }
    func fetchSubscriptions(configuration: HubConfiguration) async throws -> SubscriptionDocument? { nil }
}

nonisolated protocol LiveActivityClient: Sendable {
    func registerLiveActivity(activityID: String, pushToken: Data,
        preferences: TokenMonitorSharedPayload.Preferences,
        configuration: HubConfiguration) async throws -> Bool
    func unregisterLiveActivity(activityID: String, configuration: HubConfiguration) async throws
}

// Credentials must never follow an HTTP redirect, even within the same host:
// a reverse proxy may redirect an authenticated API request to a login service.
nonisolated final class HubRedirectGuard: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(
        _ session: URLSession, task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

actor HubClient: HubDataClient, LiveActivityClient {
    private let session: URLSession
    private let decoder = JSONDecoder()

    private let redirectGuard = HubRedirectGuard()

    init(session: URLSession? = nil) {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.urlCredentialStorage = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.timeoutIntervalForRequest = 60
        configuration.timeoutIntervalForResource = 60 * 60
        self.session = session ?? URLSession(configuration: configuration)
    }

    func fetchStats(configuration: HubConfiguration) async throws -> HubStats {
        try await fetch(HubStats.self, path: "api/stats", configuration: configuration)
    }

    func fetchHistory(configuration: HubConfiguration) async throws -> UsageHistory {
        try await fetch(UsageHistory.self, path: "api/history", configuration: configuration)
    }

    func fetchDashboardDevices(configuration: HubConfiguration) async throws -> [DashboardHistorySource] {
        struct Response: Decodable { let devices: [DashboardHistorySource] }
        return try await fetch(Response.self, path: "api/devices", configuration: configuration).devices
    }

    func fetchDashboardRange(deviceID: String, selection: String, dates: ClosedRange<String>, revision: String,
                             configuration: HubConfiguration) async throws -> UsagePeriod? {
        let query = [URLQueryItem(name: "deviceId", value: deviceID), URLQueryItem(name: "revision", value: revision)]
        // Older and current Hubs both expose named ranges without the daily=1 flag.
        let index = try await fetch(DashboardRangeIndex.self, path: "api/fixed-ranges", configuration: configuration, query: query)
        guard index.revision == revision, let range = index.ranges[selection],
              range.start == dates.lowerBound, range.end == dates.upperBound,
              (0...32).contains(range.firstPage), (0...(32 - range.firstPage)).contains(range.pageCount)
        else { return nil }
        var sessions: [String: SessionUsage] = [:]
        var projects: [String: UsagePeriod.Project] = [:]
        for offset in 0..<range.pageCount {
            try Task.checkCancellation()
            let page = try await fetch(DashboardRangePage.self, path: "api/fixed-ranges", configuration: configuration,
                                       query: query + [URLQueryItem(name: "page", value: String(range.firstPage + offset))])
            for entry in page.rows {
                guard entry.range == selection else { return nil }
                if let session = entry.session {
                    guard sessions.updateValue(session, forKey: entry.key) == nil else { return nil }
                } else if let project = entry.project {
                    guard projects.updateValue(project, forKey: entry.key) == nil else { return nil }
                }
            }
        }
        guard sessions.count == range.sessions, projects.count == range.projects else { return nil }
        var result = range.totals
        result.sessions = sessions
        result.projects = projects
        return result
    }

    func fetchModelAliases(configuration: HubConfiguration) async throws -> ModelAliasDocument? {
        do {
            return try await fetch(ModelAliasDocument.self, path: "api/sync/settings/modelAliases", configuration: configuration)
        } catch HubClientError.httpStatus(404) {
            return nil
        }
    }

    func fetchSubscriptions(configuration: HubConfiguration) async throws -> SubscriptionDocument? {
        do {
            return try await fetch(SubscriptionDocument.self, path: "api/subscriptions", configuration: configuration)
        } catch HubClientError.httpStatus(404) { return nil }
    }

    func registerLiveActivity(
        activityID: String,
        pushToken: Data,
        preferences: TokenMonitorSharedPayload.Preferences,
        configuration: HubConfiguration
    ) async throws -> Bool {
        let payload = LiveActivityRegistrationPayload(
            activityID: activityID,
            token: pushToken.map { String(format: "%02x", $0) }.joined(),
            preferences: .init(
                liveActivityEnabled: preferences.liveActivityEnabled,
                hiddenLimitProviders: preferences.hiddenLimitProviders ?? [],
                providerIDs: preferences.liveLayout.referencedProviderIDs,
                accountKeys: preferences.liveLayout.referencedAccountKeys
            )
        )
        var request = request(
            path: "api/live-activities/register",
            configuration: configuration
        )
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(payload)
        let (data, response) = try await session.data(for: request, delegate: redirectGuard)
        try Self.validate(response)
        let result = try decoder.decode(
            LiveActivityRegistrationResponse.self,
            from: data
        )
        return result.pushEnabled
    }

    func unregisterLiveActivity(
        activityID: String,
        configuration: HubConfiguration
    ) async throws {
        var request = request(
            path: "api/live-activities/\(activityID)",
            configuration: configuration
        )
        request.httpMethod = "DELETE"
        let (_, response) = try await session.data(for: request, delegate: redirectGuard)
        try Self.validate(response)
    }

    func statsStream(
        configuration: HubConfiguration
    ) -> AsyncThrowingStream<HubStats, any Error> {
        var request = request(path: "api/stats/stream", configuration: configuration)
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        request.setValue("3", forHTTPHeaderField: "x-token-monitor-stream")
        let session = session

        return AsyncThrowingStream(bufferingPolicy: .bufferingNewest(1)) { continuation in
            let task = Task {
                do {
                    let (bytes, response) = try await session.bytes(for: request, delegate: redirectGuard)
                    try Self.validate(response)
                    guard response.mimeType?.lowercased() == "text/event-stream" else {
                        throw HubClientError.invalidResponse
                    }
                    var parser = SSEDecoder()
                    let eventDecoder = JSONDecoder()
                    for try await byte in bytes {
                        try Task.checkCancellation()
                        if let stats = try parser.consume(byte: byte, decoder: eventDecoder) {
                            continuation.yield(stats)
                        }
                    }
                    continuation.finish(throwing: HubClientError.streamEnded)
                } catch is CancellationError {
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in
                task.cancel()
            }
        }
    }

    private func fetch<Value: Decodable & Sendable>(
        _ type: Value.Type,
        path: String,
        configuration: HubConfiguration,
        query: [URLQueryItem] = []
    ) async throws -> Value {
        let (data, response) = try await session.data(
            for: request(path: path, configuration: configuration, query: query), delegate: redirectGuard
        )
        try Self.validate(response)
        return try decoder.decode(type, from: data)
    }

    private func request(path: String, configuration: HubConfiguration, query: [URLQueryItem] = []) -> URLRequest {
        let url = configuration.baseURL.appending(path: path)
        var request = URLRequest(url: query.isEmpty ? url : url.appending(queryItems: query))
        request.httpMethod = "GET"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.httpShouldHandleCookies = false
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if !configuration.secret.isEmpty {
            request.setValue(
                "Bearer \(configuration.secret)",
                forHTTPHeaderField: "Authorization"
            )
        }
        return request
    }

    nonisolated private static func validate(_ response: URLResponse) throws {
        guard let response = response as? HTTPURLResponse else {
            throw HubClientError.invalidResponse
        }
        guard (200..<300).contains(response.statusCode) else {
            throw HubClientError.httpStatus(response.statusCode)
        }
    }
}

/// Only data choices cross to the Hub; presentation stays in the app group.
nonisolated struct LiveActivityRegistrationPayload: Encodable, Sendable {
    struct Preferences: Encodable, Sendable {
        let liveActivityEnabled: Bool
        let hiddenLimitProviders: [String]
        let providerIDs: [String]
        let accountKeys: [String]
    }

    let activityID: String
    let token: String
    let preferences: Preferences
}

nonisolated struct LiveActivityRegistrationResponse: Decodable, Sendable {
    let pushEnabled: Bool

    private enum CodingKeys: String, CodingKey {
        case pushEnabled
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        pushEnabled = try container.decodeIfPresent(Bool.self, forKey: .pushEnabled) ?? false
    }
}
