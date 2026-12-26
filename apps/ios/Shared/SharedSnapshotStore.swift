import Foundation

nonisolated struct SharedSnapshotStore: Sendable {
    static let appGroupIdentifier = "group.com.javis.tokenmonitor.ios"
    static let payloadFilename = "token-monitor-surfaces.json"

    let fileURL: URL?

    init(fileURL: URL? = SharedSnapshotStore.defaultFileURL()) {
        self.fileURL = fileURL
    }

    func load() throws -> TokenMonitorSharedPayload {
        guard let fileURL else {
            return TokenMonitorSharedPayload()
        }
        guard FileManager.default.fileExists(atPath: fileURL.path) else {
            return TokenMonitorSharedPayload()
        }
        let data = try Data(contentsOf: fileURL)
        let decoder = JSONDecoder()
        let payload: TokenMonitorSharedPayload
        do {
            payload = try decoder.decode(TokenMonitorSharedPayload.self, from: data)
        } catch is DecodingError {
            // Recover independently readable preferences when the snapshot is damaged.
            struct Envelope: Decodable {
                let version: Int
                let preferences: TokenMonitorSharedPayload.Preferences
            }
            guard let envelope = try? decoder.decode(Envelope.self, from: data),
                  envelope.version == TokenMonitorSharedPayload.currentVersion else { return .init() }
            return .init(preferences: envelope.preferences)
        }
        guard payload.version == TokenMonitorSharedPayload.currentVersion else {
            return TokenMonitorSharedPayload()
        }
        return payload
    }

    func updateSnapshot(_ snapshot: TokenMonitorSharedPayload.Snapshot, owner: Data? = nil) throws {
        var payload = try load()
        payload.snapshotOwner = owner
        payload.snapshot = snapshot
        // Session titles and projects are for the live activity only, never the widget cache.
        payload.snapshot?.agents?.rows = nil
        try save(payload)
    }

    func clearSnapshot() throws {
        // Clearing must also recover a damaged cache, while keeping any readable preferences.
        var payload = try load()
        payload.snapshotOwner = nil
        payload.snapshot = nil
        try save(payload)
    }

    func updatePreferences(_ preferences: TokenMonitorSharedPayload.Preferences) throws {
        var payload = try load()
        payload.preferences = preferences
        try save(payload)
    }

    private func save(_ payload: TokenMonitorSharedPayload) throws {
        guard let fileURL else {
            return
        }
        let parent = fileURL.deletingLastPathComponent()
        try FileManager.default.createDirectory(
            at: parent,
            withIntermediateDirectories: true
        )
        let data = try JSONEncoder().encode(payload)
        try data.write(to: fileURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    private static func defaultFileURL() -> URL? {
        FileManager.default
            .containerURL(
                forSecurityApplicationGroupIdentifier: appGroupIdentifier
            )?
            .appending(path: payloadFilename)
    }
}
