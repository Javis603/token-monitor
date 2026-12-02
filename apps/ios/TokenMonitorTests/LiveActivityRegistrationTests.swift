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
    func registerLiveActivity(activityID: String, pushToken: Data,
        preferences: TokenMonitorSharedPayload.Preferences,
        configuration: HubConfiguration) async throws -> Bool {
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
    private func destination(_ host: String) -> HubConfiguration {
        HubConfiguration(baseURL: URL(string: "https://\(host).example")!, secret: host)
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
        preferences.hiddenLimitProviders = ["codex"]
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
