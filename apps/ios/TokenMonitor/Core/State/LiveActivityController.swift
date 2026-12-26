import ActivityKit
import Foundation
import Observation
import UIKit

// ActivityKit exposes these async calls as concurrent while Activity remains a
// framework-owned reference type without a Sendable annotation. Keep the
// unchecked boundary small and call only ActivityKit's own thread-safe methods.
nonisolated private struct ActivityReference: @unchecked Sendable {
    let activity: Activity<TokenMonitorActivityAttributes>

    func update(
        _ content: ActivityContent<TokenMonitorActivityAttributes.ContentState>
    ) async {
        await activity.update(content)
    }

    func end(
        _ content: ActivityContent<TokenMonitorActivityAttributes.ContentState>?,
        dismissalPolicy: ActivityUIDismissalPolicy
    ) async {
        await activity.end(content, dismissalPolicy: dismissalPolicy)
    }
}

@MainActor
@Observable
final class LiveActivityController {
    private(set) var isActive = false
    private(set) var errorMessage: String?
    private(set) var remoteUpdatesEnabled = false
    private(set) var remoteUpdateMessage: String?

    private(set) var activitiesAllowed = ActivityAuthorizationInfo().areActivitiesEnabled
    private(set) var automaticStartEnabled = false
    private var startID: String?
    private var startToken: Data?
    @ObservationIgnored private var startUpdates: Task<Void, Never>?
    @ObservationIgnored private var activityUpdates: Task<Void, Never>?
    @ObservationIgnored private var authorizationUpdates: Task<Void, Never>?
    private let registrations: LiveActivityRegistrationCoordinator
    private var configuration: HubConfiguration?
    private var configured = false
    private var generation = UUID()
    private var endingTask: Task<Void, Never>?
    private var latestPreferences = TokenMonitorSharedPayload.Preferences.default
    private var dismissed = false
    private var activityToken: Data?
    private var observedID: String?
    @ObservationIgnored private var tokenUpdates: Task<Void, Never>?
    @ObservationIgnored private var stateUpdates: Task<Void, Never>?

    private static var activities: [Activity<TokenMonitorActivityAttributes>] {
        Activity<TokenMonitorActivityAttributes>.activities.filter {
            $0.activityState != .ended && $0.activityState != .dismissed
        }
    }

    init(client: any LiveActivityClient = HubClient(),
         bindingStore: any LiveActivityBindingStore = KeychainLiveActivityBindingStore()) {
        registrations = LiveActivityRegistrationCoordinator(client: client, bindingStore: bindingStore)
        refreshStatus()
    }

    deinit {
        startUpdates?.cancel()
        activityUpdates?.cancel()
        authorizationUpdates?.cancel()
        tokenUpdates?.cancel()
        stateUpdates?.cancel()
    }

    func refreshStatus() {
        isActive = !Self.activities.isEmpty
        if !isActive {
            remoteUpdatesEnabled = false
            remoteUpdateMessage = nil
        }
    }

    func configure(_ configuration: HubConfiguration?) {
        guard !configured || self.configuration != configuration else { return }
        latestPreferences = (try? SharedSnapshotStore().load().preferences) ?? .default
        resetSubscription()
        let authorization = ActivityAuthorizationInfo()
        activitiesAllowed = authorization.areActivitiesEnabled
        let active = Self.activities
        var ids = Set<String>()
        if let configuration, latestPreferences.liveActivityEnabled, activitiesAllowed {
            startID = registrations.savedStartID(at: configuration) ?? Self.newStartID()
            ids = Set(active.map(\.id))
            if let startID { ids.insert(startID) }
        }
        let restored = registrations.restore(ids, at: configuration)
        configured = true
        generation = UUID()
        self.configuration = configuration
        registrations.configure(configuration)
        // A cold remote start has no update-token journal entry yet. Its
        // attributes must match the subscription restored for this exact Hub.
        let owner = active.first {
            Self.belongsToCurrentHub(activityID: $0.id, remoteStartID: $0.attributes.startID,
                                     startID: startID, restored: restored)
        }
        retireActivities(keeping: owner?.id)
        if let owner { observe(owner) }
        observeSystem(authorization)
        subscribeIfNeeded()
    }

    nonisolated static func belongsToCurrentHub(
        activityID: String, remoteStartID: String?, startID: String?, restored: Set<String>
    ) -> Bool {
        if let remoteStartID { return remoteStartID == startID && restored.contains(remoteStartID) }
        return restored.contains(activityID)
    }

    private static func newStartID() -> String { "start-" + UUID().uuidString }

    private func observeSystem(_ authorization: ActivityAuthorizationInfo) {
        guard activityUpdates == nil else { return }
        activityUpdates = Task { [weak self] in
            for await activity in Activity<TokenMonitorActivityAttributes>.activityUpdates {
                guard let self, !Task.isCancelled else { return }
                guard let owner = activity.attributes.startID, self.observedID != activity.id,
                      activity.activityState != .ended, activity.activityState != .dismissed else { continue }
                // A delayed start from the previous Hub or a race with a local
                // start must never attach a second activity to this Hub.
                guard owner == self.startID, self.latestPreferences.liveActivityEnabled,
                      !Self.activities.contains(where: { $0.id == self.observedID }) else {
                    await ActivityReference(activity: activity).end(nil, dismissalPolicy: .immediate)
                    continue
                }
                // The Hub can see an idle interval while the app is suspended.
                // A new start from this subscription begins a new session.
                self.dismissed = false
                self.observe(activity)
                self.refreshStatus()
            }
        }
        authorizationUpdates = Task { [weak self] in
            for await enabled in authorization.activityEnablementUpdates {
                guard let self, !Task.isCancelled else { return }
                self.activitiesAllowed = enabled
                if enabled {
                    self.subscribeIfNeeded()
                } else {
                    self.resetSubscription()
                    self.registrations.retireAll()
                    await self.endAll()
                }
            }
        }
    }

    private func resetSubscription() {
        dismissed = false
        startUpdates?.cancel()
        startUpdates = nil
        startID = nil
        startToken = nil
        automaticStartEnabled = false
    }

    private func subscribeIfNeeded() {
        guard configuration != nil, latestPreferences.liveActivityEnabled, startUpdates == nil, activitiesAllowed else { return }
        let id = startID ?? Self.newStartID()
        startID = id
        startToken = Activity<TokenMonitorActivityAttributes>.pushToStartToken
        startUpdates = Task { [weak self] in
            await self?.registerStartToken()
            for await token in Activity<TokenMonitorActivityAttributes>.pushToStartTokenUpdates {
                guard let self, !Task.isCancelled, self.startID == id else { return }
                self.startToken = token
                await self.registerStartToken()
            }
        }
    }

    private func registerStartToken() async {
        guard let id = startID, let token = startToken, latestPreferences.liveActivityEnabled else { return }
        let enabled = try? await registrations.register(activityID: id, pushToken: token, preferences: latestPreferences)
        guard startID == id, startToken == token else { return }
        automaticStartEnabled = enabled == true
    }

    func setEnabled(
        _ enabled: Bool,
        snapshot: TokenMonitorSharedPayload.Snapshot?,
        preferences: TokenMonitorSharedPayload.Preferences
    ) async {
        latestPreferences = preferences
        if enabled {
            guard canPublish else {
                errorMessage = String(localized: "Connect to a Hub before starting Live Activity.")
                return
            }
            await update(snapshot: snapshot, preferences: preferences)
        } else {
            resetSubscription()
            registrations.retireAll()
            await endAll()
        }
    }

    func update(
        snapshot: TokenMonitorSharedPayload.Snapshot?,
        preferences: TokenMonitorSharedPayload.Preferences,
        userInitiated: Bool = false
    ) async {
        guard preferences.liveActivityEnabled, canPublish, activitiesAllowed else {
            return
        }
        let generation = generation
        latestPreferences = preferences
        subscribeIfNeeded()
        await endingTask?.value
        guard self.generation == generation, !Task.isCancelled, latestPreferences == preferences else { return }
        let state = snapshot.map { Self.contentState(snapshot: $0, preferences: preferences) }
        // Acknowledging a start token is not evidence that iOS received a
        // push. Foreground reconciliation must never wait on the network.
        if userInitiated || state?.isConfirmedIdle == true { dismissed = false }
        let existing = Self.activities.first { $0.id == observedID }
        let action = Self.action(for: state, hasActivity: existing != nil,
                                 foreground: UIApplication.shared.applicationState == .active,
                                 dismissed: dismissed)
        errorMessage = nil
        switch action {
        case .wait:
            refreshStatus()
        case .end:
            await endAll()
        case .start:
            guard let state, Self.activities.isEmpty else { return }
            let attributes = TokenMonitorActivityAttributes()
            let content = Self.content(for: state)
            do {
                // Unsigned builds without aps-environment support local updates only.
                let remote = try? Activity.request(attributes: attributes, content: content, pushType: .token)
                let activity = try remote ?? Activity.request(attributes: attributes, content: content)
                observe(activity)
                isActive = true
            } catch {
                errorMessage = error.localizedDescription
                isActive = false
            }
        case .update:
            guard let activity = existing else { return }
            let current = activity.content
            // Privacy changes must reach a restored card even while offline.
            if let next = state.map(Self.content) ?? Self.redaction(of: current, preferences: preferences),
               Self.needsUpdate(from: current.state, to: next.state) {
                await ActivityReference(activity: activity).update(next)
            }
            guard self.generation == generation, !Task.isCancelled, observedID == activity.id else { return }
            if let token = activityToken ?? activity.pushToken {
                await registerPushToken(token, activityID: activity.id, preferences: latestPreferences)
            }
        }
        await registerStartToken()
    }

    private var canPublish: Bool {
        // Explicit developer fixture only; no normal Settings path can opt in.
        LaunchOptions.has("sample-live-activity") || configuration != nil
    }

    private func endAll() async {
        generation = UUID()
        retireActivities()
        await endingTask?.value
    }

    private func stopObserving() {
        tokenUpdates?.cancel()
        stateUpdates?.cancel()
        observedID = nil
        activityToken = nil
    }

    private func retireActivities(keeping owner: String? = nil) {
        stopObserving()
        let activities = Activity<TokenMonitorActivityAttributes>.activities
            .filter { $0.id != owner }.map { ActivityReference(activity: $0) }
        for reference in activities { registrations.retire(activityID: reference.activity.id) }
        let previous = endingTask
        endingTask = Task {
            await previous?.value
            for reference in activities {
                await reference.end(nil, dismissalPolicy: .immediate)
            }
        }
        errorMessage = nil
        isActive = owner != nil
        remoteUpdatesEnabled = false
        remoteUpdateMessage = nil
    }

    private func observe(_ activity: Activity<TokenMonitorActivityAttributes>) {
        let activityID = activity.id
        guard observedID != activityID else { return }
        if let observedID { registrations.retire(activityID: observedID) }
        stopObserving()
        observedID = activityID
        if activity.pushToken == nil {
            remoteUpdateMessage = String(localized: "Waiting for an APNs push token.")
        }
        let generation = generation
        tokenUpdates = Task { [weak self] in
            if let token = activity.pushToken, let self, self.generation == generation, !Task.isCancelled {
                self.activityToken = token
                await self.registerPushToken(token, activityID: activityID, preferences: self.latestPreferences)
            }
            for await pushToken in activity.pushTokenUpdates {
                guard let self, self.generation == generation, !Task.isCancelled else { return }
                self.activityToken = pushToken
                self.remoteUpdateMessage = nil
                await self.registerPushToken(
                    pushToken,
                    activityID: activityID,
                    preferences: self.latestPreferences
                )
            }
        }
        stateUpdates = Task { [weak self] in
            // APNs can end an Activity without a local empty Hub frame.
            for await status in activity.activityStateUpdates where status == .ended || status == .dismissed {
                guard let self, self.generation == generation, !Task.isCancelled else { return }
                self.dismissed = status == .dismissed
                self.stopObserving()
                self.registrations.retire(activityID: activityID)
                self.refreshStatus()
                return
            }
        }
    }

    private func registerPushToken(
        _ pushToken: Data,
        activityID: String,
        preferences: TokenMonitorSharedPayload.Preferences
    ) async {
        guard configuration != nil, preferences.liveActivityEnabled else {
            return
        }
        let generation = generation
        do {
            let result = try await registrations.register(
                activityID: activityID,
                pushToken: pushToken,
                startID: startID,
                preferences: preferences
            )
            guard self.generation == generation, observedID == activityID, !Task.isCancelled, let pushEnabled = result else { return }
            remoteUpdatesEnabled = pushEnabled
            remoteUpdateMessage = pushEnabled
                ? nil
                : String(localized: "Hub accepted the Activity, but APNs remote updates are not configured.")
        } catch {
            guard self.generation == generation, observedID == activityID, !Task.isCancelled else { return }
            remoteUpdatesEnabled = false
            remoteUpdateMessage = String(localized: "Hub registration failed; remote updates are unavailable.")
        }
    }

    nonisolated enum Action { case wait, start, update, end }

    /// Only a complete, fresh observation can establish either edge of a session.
    nonisolated static func action(for state: ActivityState?, hasActivity: Bool, foreground: Bool,
                                  dismissed: Bool = false) -> Action {
        guard let state, state.isReliable else {
            return hasActivity ? .update : .wait
        }
        guard state.agents.count > 0 else { return hasActivity ? .end : .wait }
        if hasActivity { return .update }
        return foreground && !dismissed ? .start : .wait
    }

    nonisolated static func needsUpdate(from old: ActivityState, to new: ActivityState) -> Bool {
        old.agents != new.agents || old.sourceStale != new.sourceStale
            || new.updatedAt.timeIntervalSince(old.updatedAt) >= 4 * 60
    }

    nonisolated static func contentState(
        snapshot: TokenMonitorSharedPayload.Snapshot,
        preferences: TokenMonitorSharedPayload.Preferences,
        now: Date = .now
    ) -> ActivityState {
        let source = snapshot.updatedAt <= now ? snapshot.updatedAt : .distantPast
        let state = ActivityState(
            updatedAt: source,
            sourceStale: snapshot.sourceStale == true || now.timeIntervalSince(source) >= 900,
            agents: snapshot.agents ?? .init(running: 0, clients: [], incomplete: true)
        )
        return (preferences.showSessionNames ? state : state.hidingNames()).fittingBudget()
    }

    nonisolated static func content(for state: ActivityState) -> ActivityContent<ActivityState> {
        ActivityContent(state: state, staleDate: state.isReliable ? state.updatedAt.addingTimeInterval(900) : .distantPast)
    }

    nonisolated static func redaction(
        of current: ActivityContent<ActivityState>, preferences: TokenMonitorSharedPayload.Preferences
    ) -> ActivityContent<ActivityState>? {
        guard !preferences.showSessionNames else { return nil }
        let hidden = current.state.hidingNames()
        guard hidden != current.state else { return nil }
        return ActivityContent(state: hidden, staleDate: current.staleDate)
    }
}
