import SwiftUI

struct SessionsView: View {
    @Environment(TokenMonitorStore.self) private var store
    @Environment(AppPreferences.self) private var preferences
    @State private var filter = SessionFilter()
    @State private var query = ""

    var body: some View {
        Group {
            if store.stats != nil {
                TimelineView(.periodic(from: .now, by: 30)) { timeline in
                    list(now: timeline.date)
                }
                .refreshable { await store.refresh() }
                .onChange(of: clients) { _, tools in
                    if let client = filter.client, !tools.contains(client) || tools.count < 2 {
                        filter.client = nil
                    }
                }
                .searchable(text: $query, prompt: "Search sessions")
            } else {
                HubUnavailableView(page: .sessions, phase: store.phase, isRefreshing: store.isRefreshing) { Task { await store.refresh() } }
            }
        }
        .background(DesignTokens.canvas)
        .rootHeader("Sessions") {
            if store.stats != nil {
                ToolbarItem { PeriodPicker(selection: sessionsPeriod, scopes: [.day, .week, .month]) }
                    .sharedBackgroundVisibility(.hidden)
                ToolbarSpacer(.fixed)
                ToolbarItem { SessionSortMenu(sortsByTokens: $filter.sortsByTokens) }
            }
        }
    }

    private var usage: UsagePeriod { store.displayPeriod(store.sessionsPeriod) }

    /// Total has no session list, so this page shows today until a period with
    /// one is picked.
    private var sessionsPeriod: Binding<UsagePeriodKey> {
        Binding { store.sessionsPeriod } set: { store.selectedPeriod = $0 }
    }

    private var clients: [String] {
        Set((usage.sessions ?? [:]).values.compactMap(\.client)).sorted()
    }

    /// What the listed tool, or every tool, used in the period.
    private var summary: some View {
        let tokens: Double?, cost: Double?, unpriced: Double?
        if let client = filter.client {
            (tokens, cost, unpriced) = (usage.clients?[client], usage.clientCosts?[client], usage.clientUnpricedTokens?[client])
        } else {
            (tokens, cost, unpriced) = (usage.totalTokens, usage.costUsd, usage.unpricedTokens)
        }
        let periodMenu = PeriodVariantMenu(selection: sessionsPeriod)
            .font(.subheadline)
            .frame(minHeight: DesignTokens.controlHeight)
        let total = VStack(alignment: .leading, spacing: 2) {
            if let tokens {
                Text(MetricFormatter.exactTokens(tokens))
                    .font(.title.weight(.semibold))
                    .foregroundStyle(Color.primary)
                    .lineLimit(1)
                    .minimumScaleFactor(0.6)
                    .accessibilityLabel("Total tokens")
                    .accessibilityValue(MetricFormatter.exactTokens(tokens))
                if let cost {
                    Text(MetricFormatter.compactUsageCost(cost, unpricedTokens: unpriced ?? 0, currency: preferences.currency))
                        .font(.subheadline)
                }
            }
        }
        .monospacedDigit()
        return VStack(alignment: .leading, spacing: 8) {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .top, spacing: 12) {
                    total.fixedSize()
                    Spacer(minLength: 0)
                    periodMenu.fixedSize()
                }
                VStack(alignment: .leading, spacing: 2) {
                    periodMenu
                    total
                }
            }
            let tools = clients
            if tools.count > 1 {
                SessionToolPicker(selection: $filter.client, clients: tools)
            }
        }
        .textCase(nil)
        .listRowInsets(EdgeInsets(top: 0, leading: 4, bottom: 8, trailing: 4))
    }

    private func list(now: Date) -> some View {
        let entries = store.sessionEntries(in: store.sessionsPeriod, filter: filter, query: query, now: now)
        let maximum = UsageRowPresentation.maximum(entries.map(\.tokens))
        return PageList {
            if store.connectionNoticePhase != .live {
                ConnectionStatusNotice(phase: store.connectionNoticePhase) { Task { await store.refresh() } }
                    .listRowInsets(EdgeInsets())
            }
            let days = groupsByDay ? SessionDay.grouped(entries) : []
            Section {
                if entries.isEmpty {
                    emptyState
                        .buttonStyle(.bordered)
                        .listRowBackground(Color.clear)
                } else if days.isEmpty {
                    rows(entries, maximum: maximum, now: now)
                }
            } header: {
                summary
            }
            .listSectionSpacing(days.isEmpty ? .default : .compact)
            ForEach(days) { day in
                Section {
                    rows(day.entries, maximum: maximum, now: now)
                } header: {
                    dayTitle(day.start, now: now)
                }
            }
            if !entries.isEmpty {
                Section {} footer: {
                    if (usage.sessionDetailsOmitted ?? 0) > 0 {
                        Text("Some session details were omitted by the sending device. Usage totals still include them.")
                    } else if usage.historyOnlyDetails == true {
                        Text("Session details unavailable")
                    }
                }
            }
        }
    }

    /// Longer periods read as a log. A ranking by tokens has no days to follow.
    private var groupsByDay: Bool { store.sessionsPeriod.scope != .day && !filter.sortsByTokens }

    private func rows(_ entries: [SessionListEntry], maximum: Double, now: Date) -> some View {
        ForEach(entries) { entry in
            NavigationLink(value: AppRoute.session(id: entry.id)) {
                SessionRow(entry: entry, maximum: maximum, now: now)
            }
        }
    }

    private func dayTitle(_ day: Date?, now: Date) -> Text {
        guard let day else { return Text("Unknown") }
        let calendar = Calendar.autoupdatingCurrent
        if calendar.isDate(day, inSameDayAs: now) { return Text("Today") }
        if calendar.date(byAdding: .day, value: 1, to: day).map({ calendar.isDate($0, inSameDayAs: now) }) == true { return Text("Yesterday") }
        return Text(day, format: .dateTime.month().day().weekday())
    }

    private var emptyState: some View {
        ContentUnavailableView {
            if !query.isEmpty || filter.client != nil {
                Label("No matching sessions", systemImage: "magnifyingglass")
            } else if usage.lacksSessionDetails(for: store.sessionsPeriod) {
                Label("Session details unavailable", systemImage: "clock")
            } else {
                Label("No sessions in this period", systemImage: "bubble.left.and.bubble.right")
            }
        } description: {
            if !query.isEmpty || filter.client != nil {
                Text("Try another tool, model, project, or session title.")
            } else {
                Text(store.sessionsPeriod.title)
            }
        } actions: {
            if filter.client != nil {
                Button("All tools") { filter.client = nil }
            } else if query.isEmpty, store.sessionsPeriod != .month {
                Button("This month") { store.selectedPeriod = .month }
            }
        }
    }
}
