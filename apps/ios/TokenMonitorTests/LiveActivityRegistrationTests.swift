import Foundation
import Testing
@testable import TokenMonitor

@MainActor
private final class MemoryBindingStore: LiveActivityBindingStore {
    var entries: [LiveActivityBinding] = []
    var fails = false
    func load() throws -> [LiveActivityBinding] { entries }
    func save(_ bindings: [LiveActivityBinding]) throws {
        if fails { throw HubClientError.invalidResponse }
        entries = bindings
    }
}

private actor ControlledActivityClient: LiveActivityClient {
    private var pending: [CheckedContinuation<Bool, any Error>] = []
    private(set) var posts: [HubConfiguration] = []
    private(set) var deletes: [HubConfiguration] = []
    private var automaticallyAcknowledge = false
    func setAutomaticallyAcknowledge(_ value: Bool) { automaticallyAcknowledge = value }
    var deleteFails = false
    func setDeleteFailure(_ fails: Bool) { deleteFails = fails }
    private(set) var payloads: [LiveActivityRegistrationPayload] = []
    func registerLiveActivity(_ payload: LiveActivityRegistrationPayload, configuration: HubConfiguration) async throws -> Bool {
        payloads.append(payload)
        posts.append(configuration)
        if automaticallyAcknowledge { return true }
        return try await withCheckedThrowingContinuation { pending.append($0) }
    }
    func unregisterLiveActivity(activityID: String, configuration: HubConfiguration) async throws {
        deletes.append(configuration)
        if deleteFails { throw HubClientError.invalidResponse }
    }
    func complete(_ index: Int, result: Result<Bool, any Error> = .success(true)) {
        pending[index].resume(with: result)
    }
}

@MainActor
struct LiveActivityRegistrationTests {
    @Test func registrationOnlySendsTheExplicitDisclosureChoice() throws {
        for consent in [false, true] {
            let payload = LiveActivityRegistrationPayload(activityID: "activity", token: "abcd",
                                                          showSessionNames: consent, startID: nil)
            let data = try JSONEncoder().encode(payload)
            let fields = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
            #expect(Set(fields.keys) == ["activityID", "token", "showSessionNames"])
            #expect(fields["showSessionNames"] as? Bool == consent)
        }
    }

    private func destination(_ host: String) -> HubConfiguration {
        HubConfiguration(baseURL: URL(string: "https://\(host).example")!, secret: host)
    }

    @Test func startSubscriptionSurvivesEndAndRotationButNeverFollowsAHubSwitch() async throws {
        let home = destination("home"), work = destination("work")
        let client = ControlledActivityClient(), journal = MemoryBindingStore()
        await client.setAutomaticallyAcknowledge(true)
        let registration = LiveActivityRegistrationCoordinator(client: client, bindingStore: journal)
        registration.configure(home)
        let id = "start-" + UUID().uuidString
        for token: UInt8 in [1, 1, 2] {
            _ = try await registration.register(activityID: id, pushToken: Data(repeating: token, count: 32),
                                                preferences: .default)
        }
        _ = try await registration.register(activityID: "live", pushToken: Data(repeating: 3, count: 32),
                                            startID: id, preferences: .default)
        let payloads = await client.payloads
        #expect(payloads.map(\.activityID) == [id, id, "live"])
        #expect(payloads.map(\.startID) == [nil, nil, id])
        #expect(payloads.first?.path == "api/live-activities/register-start")
        #expect(payloads.last?.path == "api/live-activities/register")
        registration.retire(activityID: "live")
        let subscription = LiveActivityBinding(id: id, configuration: home)
        try #require(await coreEventually { journal.entries == [subscription] })
        let restart = LiveActivityRegistrationCoordinator(client: client, bindingStore: journal)
        #expect(restart.savedStartID(at: work) == nil)
        #expect(restart.savedStartID(at: home) == id)
        let restored = restart.restore([id], at: home)
        let data = Data(#"{"title":"Token Monitor","startID":"\#(id)"}"#.utf8)
        let attributes = try JSONDecoder().decode(TokenMonitorActivityAttributes.self, from: data)
        #expect(LiveActivityController.belongsToCurrentHub(activityID: "new", remoteStartID: attributes.startID,
                                                          startID: id, restored: restored))
        #expect(!LiveActivityController.belongsToCurrentHub(activityID: "new", remoteStartID: attributes.startID,
                                                           startID: "another", restored: restored))
        #expect(!LiveActivityController.belongsToCurrentHub(activityID: "new", remoteStartID: attributes.startID,
                                                           startID: id, restored: []))
        restart.configure(home)
        restart.configure(work)
        try #require(await coreEventually { journal.entries.isEmpty })
        #expect(await client.deletes == [home, home])
    }

    @Test func disableRemovesBothStartAndUpdateRegistrations() async throws {
        let home = destination("home")
        let client = ControlledActivityClient(), journal = MemoryBindingStore()
        await client.setAutomaticallyAcknowledge(true)
        let registration = LiveActivityRegistrationCoordinator(client: client, bindingStore: journal)
        registration.configure(home)
        let id = "start-" + UUID().uuidString
        _ = try await registration.register(activityID: id, pushToken: Data([1]), preferences: .default)
        _ = try await registration.register(activityID: "live", pushToken: Data([2]), startID: id, preferences: .default)
        registration.retireAll()
        try #require(await coreEventually { journal.entries.isEmpty })
        #expect(await client.deletes == [home, home])
    }

    @Test func coldLaunchRestoresOnlyLiveBindingsAtTheSavedDestination() async throws {
        let client = ControlledActivityClient(), journal = MemoryBindingStore()
        let home = destination("home"), work = destination("work")
        let live = LiveActivityBinding(id: "live", configuration: home)
        journal.entries = [live, .init(id: "foreign", configuration: work)]
        let coordinator = LiveActivityRegistrationCoordinator(client: client, bindingStore: journal)
        #expect(coordinator.restore(["live", "foreign"], at: home) == ["live"])
        coordinator.configure(home)
        try #require(await coreEventually { journal.entries == [live] })
        #expect(await client.deletes == [work])
        coordinator.configure(work)
        try #require(await coreEventually { journal.entries.isEmpty })
        #expect(await client.deletes == [work, home])
    }

    @Test func latePostIsCleanedAtOriginalDestinationAndCannotReportRemoteEnabled() async throws {
        let client = ControlledActivityClient()
        let journal = MemoryBindingStore()
        let coordinator = LiveActivityRegistrationCoordinator(client: client, bindingStore: journal)
        let a = destination("a"), b = destination("b")
        coordinator.configure(a)
        let post = Task { try await coordinator.register(activityID: "activity", pushToken: Data([1]), preferences: .default) }
        try #require(await coreEventually { await client.posts.count == 1 })
        #expect(journal.entries.first?.configuration == a)
        coordinator.configure(b)
        await client.complete(0)
        #expect(try await post.value == nil)
        try #require(await coreEventually { await client.deletes.contains(a) })
        #expect(await client.deletes.allSatisfy { $0 == a })
        #expect(journal.entries.isEmpty)
    }

    @Test func ambiguousPostFailureAfterDisableStillGetsDeleted() async throws {
        let client = ControlledActivityClient()
        let journal = MemoryBindingStore()
        let coordinator = LiveActivityRegistrationCoordinator(client: client, bindingStore: journal)
        let destination = destination("a")
        coordinator.configure(destination)
        let post = Task { try await coordinator.register(activityID: "activity", pushToken: Data([1]), preferences: .default) }
        try #require(await coreEventually { await client.posts.count == 1 })
        coordinator.retireAll()
        await client.complete(0, result: .failure(HubClientError.invalidResponse))
        #expect(try await post.value == nil)
        try #require(await coreEventually { await client.deletes.contains(destination) })
        #expect(journal.entries.isEmpty)
    }

    @Test func restartRetainsFailedCleanupAndRetriesWithoutRetargeting() async throws {
        let client = ControlledActivityClient()
        let journal = MemoryBindingStore()
        let a = destination("a"), b = destination("b")
        journal.entries = [.init(id: "old-activity", configuration: a)]
        await client.setDeleteFailure(true)
        let coordinator = LiveActivityRegistrationCoordinator(client: client, bindingStore: journal)
        coordinator.configure(b)
        try #require(await coreEventually { await client.deletes.count == 1 })
        #expect(journal.entries.count == 1)
        await client.setDeleteFailure(false)
        coordinator.configure(nil)
        try #require(await coreEventually { journal.entries.isEmpty })
        #expect(await client.deletes.allSatisfy { $0 == a })
    }

    @Test func registrationsReuseAcceptedWirePreferencesAndRetryAmbiguousChanges() async throws {
        let client = ControlledActivityClient()
        let coordinator = LiveActivityRegistrationCoordinator(client: client, bindingStore: MemoryBindingStore())
        coordinator.configure(destination("a"))
        var preferences = TokenMonitorSharedPayload.Preferences.default
        preferences.liveActivityEnabled = true
        func submit(_ preferences: TokenMonitorSharedPayload.Preferences) -> Task<Bool?, any Error> {
            Task { try await coordinator.register(activityID: "id", pushToken: Data([1]), preferences: preferences) }
        }
        let initial = submit(preferences)
        let concurrent = submit(preferences)
        try #require(await coreEventually { await client.posts.count == 1 })
        await client.setAutomaticallyAcknowledge(true)
        await client.complete(0)
        #expect(try await initial.value == true)
        #expect(try await concurrent.value == true)
        preferences.currencyCode = "JPY"
        #expect(try await submit(preferences).value == true)
        #expect(await client.posts.count == 1)
        await client.setAutomaticallyAcknowledge(false)
        preferences.showSessionNames = true
        let changed = submit(preferences)
        try #require(await coreEventually { await client.posts.count == 2 })
        await client.complete(1, result: .failure(HubClientError.invalidResponse))
        await #expect(throws: (any Error).self) { try await changed.value }
        let retry = submit(preferences)
        try #require(await coreEventually { await client.posts.count == 3 })
        await client.complete(2)
        #expect(try await retry.value == true)
    }

    @Test func journalFailurePreventsSendingAPushToken() async throws {
        let client = ControlledActivityClient()
        let journal = MemoryBindingStore()
        journal.fails = true
        let coordinator = LiveActivityRegistrationCoordinator(client: client, bindingStore: journal)
        coordinator.configure(destination("a"))
        await #expect(throws: (any Error).self) {
            _ = try await coordinator.register(activityID: "activity", pushToken: Data([1]), preferences: .default)
        }
        #expect(await client.posts.isEmpty)
    }
}
