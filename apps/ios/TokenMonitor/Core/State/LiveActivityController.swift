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

    func end() async {
        await activity.end(nil, dismissalPolicy: .immediate)
    }
}

@MainActor
@Observable
final class LiveActivityController {
    private(set) var errorMessage: String?
    private(set) var activitiesAllowed = ActivityAuthorizationInfo().areActivitiesEnabled
    var isActive: Bool { activity != nil }

    private var owner: Data?
    private var activity: Activity<TokenMonitorActivityAttributes>?
    private var dismissed = false
    private var revision = 0
    @ObservationIgnored private var endingTask: Task<Void, Never>?
    @ObservationIgnored private var stateUpdates: Task<Void, Never>?
    @ObservationIgnored private var authorizationUpdates: Task<Void, Never>?

    deinit {
        stateUpdates?.cancel()
        authorizationUpdates?.cancel()
    }

    func configure(owner: Data?, enabled: Bool) {
        self.owner = owner
        let authorization = ActivityAuthorizationInfo()
        activitiesAllowed = authorization.areActivitiesEnabled
        // On relaunch only resume a card belonging to the selected Hub.
        let existing = Activity<TokenMonitorActivityAttributes>.activities
        let restored = existing.first {
            enabled && activitiesAllowed && $0.attributes.belongs(to: owner)
                && $0.activityState != .ended && $0.activityState != .dismissed
        }
        retireActivities(existing.filter { $0.id != restored?.id })
        if let restored { observe(restored) }

        guard authorizationUpdates == nil else { return }
        authorizationUpdates = Task { [weak self] in
            for await enabled in authorization.activityEnablementUpdates {
                guard let self, !Task.isCancelled else { return }
                self.activitiesAllowed = enabled
                if !enabled { await self.endAll() }
            }
        }
    }

    func refreshStatus() {
        activitiesAllowed = ActivityAuthorizationInfo().areActivitiesEnabled
        if let activity { handleState(activity.activityState) }
    }

    func setEnabled(
        _ enabled: Bool,
        snapshot: TokenMonitorSharedPayload.Snapshot?,
        preferences: TokenMonitorSharedPayload.Preferences
    ) async {
        guard enabled else { await endAll(); return }
        guard owner != nil else {
            errorMessage = String(localized: "Connect to a Hub before starting Live Activity.")
            return
        }
        await update(snapshot: snapshot, preferences: preferences)
    }

    func update(
        snapshot: TokenMonitorSharedPayload.Snapshot?,
        preferences: TokenMonitorSharedPayload.Preferences,
        userInitiated: Bool = false
    ) async {
        guard preferences.liveActivityEnabled, let owner, activitiesAllowed else { return }
        revision += 1
        let revision = revision
        await endingTask?.value
        guard self.revision == revision, !Task.isCancelled else { return }
        refreshStatus()
        guard activitiesAllowed else { return }
        let state = snapshot.map { Self.contentState(snapshot: $0, preferences: preferences) }
        if userInitiated || state?.isConfirmedIdle == true { dismissed = false }
        let action = Self.action(for: state, hasActivity: isActive,
                                 foreground: UIApplication.shared.applicationState == .active,
                                 dismissed: dismissed)
        errorMessage = nil
        switch action {
        case .wait:
            break
        case .end:
            await endAll()
        case .start:
            guard let state else { return }
            do {
                let attributes = TokenMonitorActivityAttributes(owner: owner)
                observe(try Activity.request(attributes: attributes, content: Self.content(for: state)))
            } catch {
                errorMessage = error.localizedDescription
            }
        case .update:
            guard let activity else { return }
            let current = activity.content
            // Privacy changes must reach a restored card even while offline.
            if let next = state.map(Self.content) ?? Self.redaction(of: current, preferences: preferences),
               Self.needsUpdate(from: current.state, to: next.state) {
                await ActivityReference(activity: activity).update(next)
            }
        }
    }

    private func endAll() async {
        retireActivities(Activity<TokenMonitorActivityAttributes>.activities)
        await endingTask?.value
    }

    private func retireActivities(_ activities: [Activity<TokenMonitorActivityAttributes>]) {
        revision += 1
        stateUpdates?.cancel()
        activity = nil
        dismissed = false
        errorMessage = nil
        guard !activities.isEmpty else { return }
        let previous = endingTask
        let references = activities.map { ActivityReference(activity: $0) }
        endingTask = Task {
            await previous?.value
            for reference in references { await reference.end() }
        }
    }

    private func observe(_ activity: Activity<TokenMonitorActivityAttributes>) {
        self.activity = activity
        stateUpdates = Task { [weak self] in
            for await status in activity.activityStateUpdates {
                guard let self, !Task.isCancelled, self.activity?.id == activity.id else { return }
                self.handleState(status)
            }
        }
    }

    private func handleState(_ status: ActivityKit.ActivityState) {
        guard status == .ended || status == .dismissed else { return }
        dismissed = status == .dismissed
        activity = nil
        stateUpdates?.cancel()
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
