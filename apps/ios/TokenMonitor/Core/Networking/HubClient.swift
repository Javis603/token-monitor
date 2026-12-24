import Foundation
import CryptoKit

nonisolated protocol HubDataClient: Sendable {
    func fetchProjectPages(device: String, revision: String, configuration: HubConfiguration) async throws -> [String: ProjectUsage]
    func fetchFixedRange(_ period: UsagePeriodKey, device: DeviceSnapshot, revision: String, now: Date, configuration: HubConfiguration) async throws -> UsagePeriod
    func fetchStats(configuration: HubConfiguration) async throws -> HubStats
    func fetchHistory(configuration: HubConfiguration) async throws -> UsageHistory
    func fetchDevices(configuration: HubConfiguration) async throws -> [DeviceSnapshot]
    func fetchAccountPresentation(configuration: HubConfiguration) async throws -> AccountPresentationDocument?
    func fetchModelAliases(configuration: HubConfiguration) async throws -> ModelAliasDocument?
    func fetchSubscriptions(configuration: HubConfiguration) async throws -> SubscriptionDocument?
    func statsStream(configuration: HubConfiguration) async -> AsyncThrowingStream<HubStats, any Error>
}

extension HubDataClient {
    func fetchProjectPages(device: String, revision: String, configuration: HubConfiguration) async throws -> [String: ProjectUsage] { throw HubClientError.invalidResponse }
    func fetchDevices(configuration: HubConfiguration) async throws -> [DeviceSnapshot] { [] }
    func fetchFixedRange(_ period: UsagePeriodKey, device: DeviceSnapshot, revision: String, now: Date, configuration: HubConfiguration) async throws -> UsagePeriod { throw HubClientError.invalidResponse }
    func fetchAccountPresentation(configuration: HubConfiguration) async throws -> AccountPresentationDocument? { nil }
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

    func fetchDevices(configuration: HubConfiguration) async throws -> [DeviceSnapshot] {
        struct Response: Decodable { let devices: [DeviceSnapshot] }
        return try await fetch(Response.self, path: "api/devices", configuration: configuration).devices
    }

    func fetchHistory(configuration: HubConfiguration) async throws -> UsageHistory {
        try await fetch(UsageHistory.self, path: "api/history", configuration: configuration)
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

    func fetchAccountPresentation(configuration: HubConfiguration) async throws -> AccountPresentationDocument? {
        try await fetch(AccountPresentationDocument.self, path: "api/sync/settings/limitAccountPresentation", configuration: configuration)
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
            preferences: .init(preferences)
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

    func fetchFixedRange(_ period: UsagePeriodKey, device: DeviceSnapshot, revision: String, now: Date, configuration: HubConfiguration) async throws -> UsagePeriod {
        guard var dates = device.rangeDates(period, now: now) else { throw HubClientError.invalidResponse }
        if period == .month, let sourceDay = device.periodWindows?.today?.key, sourceDay < dates.end {
            dates.end = sourceDay
        }
        var items = [URLQueryItem(name: "deviceId", value: device.id)]
        // Use the Hub's canonical named aggregation when it covers the requested
        // dates. After a source rolls over, or for Today/Month, select daily slices.
        if period.isFixed {
            let index = try await fetch(FixedRangeIndex.self, path: "api/fixed-ranges", query: items, configuration: configuration)
            guard index.revision == revision else { throw HubClientError.invalidResponse }
            if let slice = index.ranges[period.rawValue], slice.start == dates.start, slice.end == dates.end {
                return try await readSlice(slice, name: period.rawValue, items: items, limit: 32, device: device,
                                           revision: revision, configuration: configuration)
            }
        }
        items.append(URLQueryItem(name: "daily", value: "1"))
        let daily = try await fetch(FixedRangeIndex.self, path: "api/fixed-ranges", query: items, configuration: configuration)
        guard daily.revision == revision, let start = Date.hubDay(from: dates.start),
              let end = Date.hubDay(from: dates.end) else { throw HubClientError.invalidResponse }
        let count = Int(end.timeIntervalSince(start) / 86400) + 1
        let keys = daily.ranges.keys.filter { $0 >= dates.start && $0 <= dates.end }.sorted()
        guard (1...31).contains(count), keys.count == count else { throw HubClientError.invalidResponse }
        var days: [String: UsagePeriod] = [:]
        var sessions: [String: SessionUsage] = [:]
        for key in keys {
            guard let slice = daily.ranges[key], slice.start == key, slice.end == key else { throw HubClientError.invalidResponse }
            let day = try await readSlice(slice, name: key, items: items, limit: 64, device: device,
                                          revision: revision, configuration: configuration)
            days[key] = day
            sessions.merge(day.sessions ?? [:]) { $0.combiningUsage(with: $1) }
        }
        var result = UsagePeriod.aggregateFixedRange(days)
        result.sessions = sessions
        return result
    }

    private func readSlice(_ slice: FixedRangeIndex.Slice, name: String, items: [URLQueryItem], limit: Int,
                           device: DeviceSnapshot, revision: String, configuration: HubConfiguration) async throws -> UsagePeriod {
        guard (0...limit).contains(slice.firstPage), (0...(limit - slice.firstPage)).contains(slice.pageCount),
              slice.sessions >= 0 else { throw HubClientError.invalidResponse }
        var usage = slice.totals
        var projects: [String: ProjectUsage] = [:]
        var sessions: [String: SessionUsage] = [:]
        do {
            for page in slice.firstPage..<(slice.firstPage + slice.pageCount) {
                let query = items + [URLQueryItem(name: "page", value: String(page)), URLQueryItem(name: "revision", value: revision)]
                let result = try await fetch(FixedRangePage.self, path: "api/fixed-ranges", query: query, configuration: configuration)
                for row in result.rows {
                    guard row.range == name else { throw HubClientError.invalidResponse }
                    if let project = row.project, projects.updateValue(project, forKey: row.key) != nil { throw HubClientError.invalidResponse }
                    if var session = row.session {
                        session.sourceDeviceID = device.id
                        session.sourceDeviceName = device.displayName
                        guard sessions.updateValue(session, forKey: row.key) == nil else { throw HubClientError.invalidResponse }
                    }
                }
            }
            guard slice.projects.map({ $0 == projects.count }) != false, sessions.count == slice.sessions else { throw HubClientError.invalidResponse }
            usage.projects = projects
            usage.sessions = sessions
        } catch HubClientError.httpStatus(409) { throw HubClientError.httpStatus(409) }
        catch {
            try Task.checkCancellation()
            usage.projectDetailsUnavailable = (slice.projects ?? 0) > 0
            usage.sessionDetailsOmitted = slice.sessions
        }
        return usage
    }

    func fetchProjectPages(device: String, revision: String, configuration: HubConfiguration) async throws -> [String: ProjectUsage] {
        struct Index: Decodable { let revision: String; let pageCount: Int }
        struct Row: Decodable {
            let key: String
            let project: ProjectUsage
            init(from decoder: Decoder) throws {
                var tuple = try decoder.unkeyedContainer()
                key = try tuple.decode(String.self)
                project = try tuple.decode(ProjectUsage.self)
            }
        }
        let path = "api/all-time-projects"
        let deviceQuery = [URLQueryItem(name: "deviceId", value: device)]
        let index = try await fetch(Index.self, path: path, query: deviceQuery, configuration: configuration)
        guard index.revision == revision, (1...32).contains(index.pageCount) else { throw HubClientError.invalidResponse }
        var digest = SHA256()
        digest.update(data: Data("[".utf8))
        var projects: [String: ProjectUsage] = [:]
        let prefix = Data(#"{"rows":["#.utf8)
        for page in 0..<index.pageCount {
            var req = request(path: path, configuration: configuration)
            req.url?.append(queryItems: deviceQuery + [URLQueryItem(name: "revision", value: revision),
                                                       URLQueryItem(name: "page", value: String(page))])
            let (data, response) = try await session.data(for: req, delegate: redirectGuard)
            try Self.validate(response)
            // The Hub hashes the compact JSON array. Keep number spellings and object key order intact.
            guard data.starts(with: prefix), data.suffix(2) == Data("]}".utf8) else { throw HubClientError.invalidResponse }
            let body = data.dropFirst(prefix.count).dropLast(2)
            let rows = try decoder.decode([String: [Row]].self, from: data)["rows"] ?? []
            guard !rows.isEmpty else { throw HubClientError.invalidResponse }
            if page > 0 { digest.update(data: Data(",".utf8)) }
            digest.update(data: body)
            for row in rows {
                guard projects.updateValue(row.project, forKey: row.key) == nil else { throw HubClientError.invalidResponse }
            }
        }
        digest.update(data: Data("]".utf8))
        let actual = digest.finalize().map { String(format: "%02x", $0) }.joined()
        guard actual == revision else { throw HubClientError.invalidResponse }
        return projects
    }

    private func fetch<Value: Decodable & Sendable>(
        _ type: Value.Type,
        path: String,
        query: [URLQueryItem] = [],
        configuration: HubConfiguration
    ) async throws -> Value {
        var req = request(path: path, configuration: configuration)
        if !query.isEmpty { req.url?.append(queryItems: query) }
        let (data, response) = try await session.data(
            for: req, delegate: redirectGuard
        )
        try Self.validate(response)
        return try decoder.decode(type, from: data)
    }

    private func request(path: String, configuration: HubConfiguration) -> URLRequest {
        var request = URLRequest(url: configuration.baseURL.appending(path: path))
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
    struct Preferences: Encodable, Equatable, Sendable {
        let liveActivityEnabled: Bool
        let hiddenLimitProviders: [String]
        let providerIDs: [String]
        let accountKeys: [String]

        init(_ preferences: TokenMonitorSharedPayload.Preferences) {
            liveActivityEnabled = preferences.liveActivityEnabled
            hiddenLimitProviders = preferences.hiddenLimitProviders ?? []
            providerIDs = preferences.liveLayout.referencedProviderIDs
            accountKeys = preferences.liveLayout.referencedAccountKeys
        }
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
