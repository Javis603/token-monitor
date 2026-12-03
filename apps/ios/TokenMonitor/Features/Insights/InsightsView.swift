import SwiftUI

struct InsightsView: View {
    @Environment(AppPreferences.self) private var preferences
    @Environment(TokenMonitorStore.self) private var store

    /// Inner width of the Activity card, measured so the heatmap can pick how
    /// many week columns fill it flush.
    @State private var activityCardWidth: Double = 0

    var body: some View {
        Group {
            if store.stats != nil {
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: DesignTokens.sectionSpacing) {
                            ConnectionStatusNotice(phase: store.connectionNoticePhase) {
                                Task { await store.refresh() }
                            }

                            section("Lifetime") {
                                LifetimeCard(summary: store.currentHistory.summary)
                            }

                            VStack(alignment: .leading, spacing: DesignTokens.headerToCardSpacing) {
                                SectionHeader("Activity")
                                SurfaceCard {
                                    ActivityHeatmap(
                                        model: heatmapModel,
                                        metric: .tokens,
                                        currency: preferences.currency
                                    )
                                }
                            }
                            .onGeometryChange(for: Double.self) { proxy in
                                proxy.size.width
                            } action: { width in
                                activityCardWidth = max(
                                    0,
                                    width - 2 * DesignTokens.cardPadding
                                )
                            }

                            section("Trend") {
                                InsightTrendCard(history: store.currentHistory)
                            }
                            .id("insights-trend")

                            SurfaceCard {
                                VStack(alignment: .leading, spacing: DesignTokens.rowDividerSpacing) {
                                    NavigationLink { ProjectsView() } label: { Label("Projects", systemImage: "folder") }
                                    Divider()
                                    NavigationLink { BreakdownDetailView(kind: .model) } label: { Label("Models", systemImage: "cpu") }
                                }
                            }

                            section("Monthly history") {
                                MonthlyHistoryCard(
                                    months: store.currentHistory.monthly ?? [],
                                    currency: preferences.currency
                                )
                            }
                            .id("monthly-history")
                        }
                        .padding(.horizontal, DesignTokens.screenPadding)
                        .padding(.top, 8)
                        .padding(.bottom, DesignTokens.sectionSpacing)
                    }
                    .refreshable {
                        await store.refresh()
                    }
                    .task {
                        #if DEBUG
                        let arguments = ProcessInfo.processInfo.arguments
                        if arguments.contains("--sample-insights-bottom") {
                            await Task.yield()
                            proxy.scrollTo("monthly-history", anchor: .top)
                        } else if let anchor = arguments
                            .first(where: { $0.hasPrefix("--sample-scroll=") })
                            .flatMap({ $0.split(separator: "=").last })
                            .map(String.init) {
                            await Task.yield()
                            proxy.scrollTo(anchor, anchor: .top)
                        }
                        #endif
                    }
                }
            } else if case let .failed(message) = store.phase {
                ContentUnavailableView {
                    Label("Offline", systemImage: "wifi.slash")
                } description: {
                    Text(message)
                } actions: {
                    Button("Refresh") { Task { await store.refresh() } }
                        .modifier(AppActionStyle())
                }
                .padding(DesignTokens.screenPadding)
            } else {
                ContentUnavailableView(
                    "No Insights",
                    systemImage: "chart.xyaxis.line",
                    description: Text(
                        "Connect a Hub to explore usage history and trends."
                    )
                )
                .padding(DesignTokens.screenPadding)
            }
        }
        .modifier(RootPageHeader("Insights"))
        .background {
            AppBackground()
        }
    }

    private var heatmapModel: HeatmapModel {
        HeatmapModel.make(
            days: store.currentHistory.daily ?? [],
            metric: .tokens,
            weekCount: HeatmapModel.columnCount(forWidth: activityCardWidth)
        )
    }

    private func section<Content: View>(
        _ title: String,
        @ViewBuilder content: () -> Content
    ) -> some View {
        VStack(alignment: .leading, spacing: DesignTokens.headerToCardSpacing) {
            SectionHeader(title)
            SurfaceCard(content: content)
        }
    }
}

#Preview {
    NavigationStack {
        InsightsView()
            .environment(TokenMonitorStore.preview)
            .environment(AppPreferences.preview)
    }
}

private struct MonthlyHistoryCard: View {
    @Environment(\.locale) private var locale

    let months: [HistoryMonth]
    let currency: AppCurrency

    var body: some View {
        if visibleMonths.isEmpty {
            Text("No Usage Yet")
                .font(.subheadline)
                .foregroundStyle(.secondary)
        } else {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(visibleMonths.enumerated()), id: \.element.id) { index, month in
                    if index > 0 {
                        Divider()
                    }
                    row(month)
                }
            }
        }
    }

    private func row(_ month: HistoryMonth) -> some View {
        HStack {
            VStack(alignment: .leading, spacing: 3) {
                Text(monthTitle(month))
                    .font(.headline)
                Text(month.activeTimeMs.map {
                    MetricFormatter.duration(milliseconds: $0, locale: locale)
                } ?? "—")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            Spacer()
            VStack(alignment: .trailing, spacing: 3) {
                Text(month.tokens.map(MetricFormatter.tokens) ?? "—")
                    .bold()
                    .monospacedDigit()
                Text(month.cost.map {
                    MetricFormatter.historyCostFromUSD($0, unpricedTokens: month.unpricedTokens, currency: currency)
                } ?? "—")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 8)
        .padding(.horizontal, 10)
        .background(alignment: .leading) {
            GeometryReader { geometry in
                Capsule()
                    .fill(DesignTokens.accent.opacity(0.10))
                    .frame(width: geometry.size.width * share(for: month))
            }
        }
        .accessibilityElement(children: .combine)
    }

    private var visibleMonths: [HistoryMonth] {
        Array(months.sorted {
            ($0.dateValue ?? .distantPast) > ($1.dateValue ?? .distantPast)
        }.prefix(6))
    }

    private var maxTokens: Double {
        visibleMonths.compactMap(\.tokens).max() ?? 0
    }

    private func share(for month: HistoryMonth) -> Double {
        guard maxTokens > 0, let tokens = month.tokens, tokens > 0 else {
            return 0
        }
        return min(1, tokens / maxTokens)
    }

    private func monthTitle(_ month: HistoryMonth) -> String {
        month.localDateValue?.formatted(.dateTime.month(.wide).year())
            ?? month.month
            ?? "Unknown month"
    }
}

private struct ProjectsView: View {
    @Environment(TokenMonitorStore.self) private var store
    @State private var selected: String?

    var body: some View {
        @Bindable var store = store
        let period = store.currentPeriod
        let projects = period.projects ?? [:]
        List {
            PeriodPicker(selection: $store.selectedPeriod)
            if store.projectDetailsIncomplete || period.totalTokens == nil {
                Text("Project details may be incomplete.").foregroundStyle(.secondary)
            }
            if projects.isEmpty { ContentUnavailableView("No project data", systemImage: "folder") }
            ForEach(projects.keys.sorted { lhs, rhs in
                let left = projects[lhs]?.tokens ?? 0, right = projects[rhs]?.tokens ?? 0
                return left == right ? lhs < rhs : left > right
            }, id: \.self) { key in
                if let project = projects[key] {
                    Button { selected = key } label: {
                        LabeledContent(project.label) { Text(MetricFormatter.exactTokens(project.tokens)).monospacedDigit() }
                    }
                }
            }
        }
        .task(id: store.projectRevisions) { await store.loadProjectPages() }
        .refreshable { await store.refresh(); await store.loadProjectPages() }
        .navigationTitle("Projects")
        .navigationDestination(item: $selected) { key in
            if let project = store.currentPeriod.projects?[key] {
                List {
                    distribution("Tools", values: project.clients, total: project.tokens, toolNames: true)
                    distribution("Models", values: project.models ?? [:], total: project.tokens, toolNames: false)
                }
                .navigationTitle(project.label)
            } else {
                ContentUnavailableView("No project data", systemImage: "folder")
            }
        }
    }

    private func distribution(_ title: LocalizedStringKey, values: [String: Double], total: Double, toolNames: Bool) -> some View {
        Section(title) {
            ForEach(values.keys.sorted { a, b in
                let left = values[a] ?? 0, right = values[b] ?? 0
                return left == right ? a < b : left > right
            }, id: \.self) { key in
                LabeledContent(toolNames ? ClientPresentation.displayName(for: key) : key) {
                    Text(MetricFormatter.exactTokens(values[key] ?? 0)).monospacedDigit()
                }
            }
            let unknown = max(0, total - values.values.reduce(0, +))
            if unknown > 0 { LabeledContent("Unknown", value: MetricFormatter.exactTokens(unknown)) }
        }
    }
}
