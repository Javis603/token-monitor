import SwiftUI

struct DashboardActivity: View {
    @Environment(AppPreferences.self) private var preferences
    @Environment(\.dynamicTypeSize) private var typeSize
    @SceneStorage("dashboard.activity.stage") private var stage: Stage = .skyline
    @State private var metric = TrendMetric.tokens
    @State private var width: CGFloat = 360
    let snapshot: DashboardSnapshot
    var panelHeight: CGFloat? = nil

    private enum Stage: String { case flow, skyline, heatmap }

    var body: some View {
        SurfaceCard {
            VStack(alignment: .leading, spacing: 12) {
                if width >= 490 && !typeSize.isAccessibilitySize {
                    HStack(spacing: 10) {
                        title
                        Spacer(minLength: 0)
                        if stage != .flow { metricPicker.pickerStyle(.segmented).fixedSize() }
                        viewPicker.pickerStyle(.segmented).fixedSize()
                    }
                } else {
                    HStack {
                        title
                        Spacer()
                        if stage != .flow { metricPicker.pickerStyle(.menu) }
                    }
                    if typeSize.isAccessibilitySize {
                        viewPicker.pickerStyle(.menu)
                    } else {
                        viewPicker.pickerStyle(.segmented)
                    }
                }

                if panelHeight != nil && (stage != .skyline || typeSize.isAccessibilitySize) {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 8) {
                            stageContent(fitsPanel: false)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .scrollBounceBehavior(.basedOnSize)
                } else {
                    stageContent(fitsPanel: panelHeight != nil)
                }
            }
            .frame(height: panelHeight.map { max(0, $0 - 2 * DesignTokens.cardPadding) }, alignment: .topLeading)
            .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        }
    }

    @ViewBuilder private func stageContent(fitsPanel: Bool) -> some View {
        if stage == .flow {
            TimelineView(.periodic(from: .now, by: 30)) { tick in
                DashboardFlow(
                    snapshot: snapshot, now: tick.date, compact: width < 490 || typeSize.isAccessibilitySize
                )
            }
        } else if let days = snapshot.history.daily, !days.isEmpty {
            let model = HeatmapModel.make(days: days, metric: metric, weekCount: 53)
            if stage == .heatmap {
                ActivityHeatmap(model: model, metric: metric, currency: preferences.currency)
            } else {
                DashboardSkyline(model: model, days: days, metric: metric, currency: preferences.currency,
                                 fitsPanel: fitsPanel, streak: snapshot.history.summary?.currentStreak)
            }
            if !fitsPanel, let streak = snapshot.history.summary?.currentStreak {
                LabeledContent("Current streak") {
                    Text("\(Int(streak)) days")
                }
                .font(.footnote)
            }
        } else {
            Text("No Usage Yet").font(.subheadline).foregroundStyle(.secondary)
        }
    }

    private var title: some View {
        Text(stage == .flow ? "Live Flow" : "Token activity").font(.headline)
    }

    private var metricPicker: some View {
        Picker("Metric", selection: $metric) {
            Text("Tokens").tag(TrendMetric.tokens)
            Text("Cost").tag(TrendMetric.cost)
        }
    }

    private var viewPicker: some View {
        Picker("Activity view", selection: $stage) {
            Text("Live Flow").tag(Stage.flow)
            Text("3D").tag(Stage.skyline)
            Text("2D").tag(Stage.heatmap)
        }
    }
}

/// On a narrow card the machine and workspace form a breadcrumb above the session.
/// A machine is attributed only when the Hub supplied that session on exactly one device.
private struct DashboardFlow: View {
    let snapshot: DashboardSnapshot
    let now: Date
    let compact: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var focused: Endpoint?

    private struct Endpoint: Identifiable {
        let id: String
        let session: SessionUsage
        let device: DeviceSnapshot?
    }

    private var endpoints: [Endpoint] {
        let usage = snapshot.period
        let ranked = (usage.sessions ?? [:]).map { key, value in
            (key: key, session: usage.sessionWithActivity(key, value, now: now))
        }.sorted { lhs, rhs in
            let leftRunning = lhs.session.isRunning(at: now), rightRunning = rhs.session.isRunning(at: now)
            if leftRunning != rightRunning { return leftRunning }
            let left = lhs.session.lastActivity, right = rhs.session.lastActivity
            if left != right { return (left ?? .distantPast) > (right ?? .distantPast) }
            let leftTokens = lhs.session.measuredTokens ?? 0, rightTokens = rhs.session.measuredTokens ?? 0
            return leftTokens == rightTokens ? lhs.key < rhs.key : leftTokens > rightTokens
        }
        return ranked.prefix(4).map { entry in
            let owners = snapshot.devices.filter { device in
                if let selected = snapshot.deviceID { return device.id == selected }
                return device.periods?[snapshot.selection.rawValue]?.sessions?[entry.key] != nil
            }
            return Endpoint(id: entry.key, session: entry.session, device: owners.count == 1 ? owners[0] : nil)
        }
    }

    var body: some View {
        let rows = endpoints
        VStack(alignment: .leading, spacing: 10) {
            if rows.isEmpty {
                deviceTools
            } else if !compact {
                graph(rows)
            } else {
                ForEach(rows) { row in
                    Button { focused = row } label: {
                        let session = row.session
                        let running = session.isRunning(at: now)
                        let color = running ? Color.mint : Color.secondary
                        VStack(alignment: .leading, spacing: 4) {
                            if row.device != nil || session.projectLabel?.isEmpty == false {
                                ViewThatFits(in: .horizontal) {
                                    HStack(spacing: 6) { origin(row) }
                                    VStack(alignment: .leading, spacing: 3) { origin(row) }
                                }
                                .font(.caption).foregroundStyle(.secondary)
                            }
                            HStack(spacing: 8) {
                                Image(systemName: "arrow.turn.down.right")
                                    .foregroundStyle(color)
                                    .symbolEffect(.pulse, isActive: running && !reduceMotion)
                                ProviderMark(provider: session.client, size: 16, isClient: true)
                                Text(verbatim: session.displayTitle ?? session.sessionId ?? row.id)
                                    .font(.subheadline.weight(.medium)).lineLimit(2)
                                Spacer(minLength: 0)
                                if running {
                                    Image(systemName: "waveform").foregroundStyle(.mint).accessibilityLabel("Running")
                                }
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .accessibilityElement(children: .combine)
                    if row.id != rows.last?.id { Divider() }
                }
            }
        }
        .sheet(item: $focused) { row in
            NavigationStack {
                ScrollView {
                    SessionRow(session: row.session, sessionKey: row.id, maximum: row.session.measuredTokens ?? 0, now: now)
                        .padding()
                }
                .navigationTitle("Session")
                .toolbar { AppNavigationItems() }
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Done") { focused = nil }
                    }
                }
            }
            .presentationDetents([.medium, .large])
        }
    }

    private struct NodeAnchors: PreferenceKey {
        static let defaultValue: [String: Anchor<CGRect>] = [:]

        static func reduce(value: inout [String: Anchor<CGRect>], nextValue: () -> [String: Anchor<CGRect>]) {
            value.merge(nextValue(), uniquingKeysWith: { _, last in last })
        }
    }

    private func graph(_ rows: [Endpoint]) -> some View {
        let sources = Dictionary(grouping: rows.compactMap(\.device), by: \.id)
            .compactMap(\.value.first).sorted { $0.id < $1.id }
        let workspaces = Set(rows.compactMap { $0.session.projectLabel }.filter { !$0.isEmpty }).sorted()
        return HStack(spacing: 28) {
            if !sources.isEmpty {
                VStack(alignment: .leading, spacing: 14) {
                    ForEach(sources) { device in
                        Label(device.displayName, systemImage: DevicePresentation.symbol(for: device.platform))
                            .anchorPreference(key: NodeAnchors.self, value: .bounds) { ["device:" + device.id: $0] }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            if !workspaces.isEmpty {
                VStack(alignment: .leading, spacing: 14) {
                    ForEach(workspaces, id: \.self) { project in
                        Label(project, systemImage: "folder")
                            .anchorPreference(key: NodeAnchors.self, value: .bounds) { ["project:" + project: $0] }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            VStack(alignment: .leading, spacing: 8) {
                ForEach(rows) { row in
                    Button { focused = row } label: {
                        HStack {
                            ProviderMark(provider: row.session.client, size: 15, isClient: true)
                            Text(verbatim: row.session.displayTitle ?? row.session.sessionId ?? row.id)
                                .lineLimit(2)
                        }
                        .padding(.vertical, 4)
                    }
                    .buttonStyle(.plain)
                    .accessibilityHint(Text(verbatim: [row.device?.displayName, row.session.projectLabel].compactMap { $0 }.joined(separator: ", ")))
                    .anchorPreference(key: NodeAnchors.self, value: .bounds) { ["session:" + row.id: $0] }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .font(.caption.weight(.medium))
        .padding(.vertical, 6)
        .backgroundPreferenceValue(NodeAnchors.self) { anchors in
            GeometryReader { geometry in
                let frames = anchors.mapValues { geometry[$0] }
                Canvas { context, _ in
                    for row in rows {
                        let device = row.device.flatMap { frames["device:" + $0.id] }
                        let project = row.session.projectLabel.flatMap { frames["project:" + $0] }
                        let endpoint = frames["session:" + row.id]
                        let color: Color = row.session.isRunning(at: now) ? .mint : .secondary.opacity(0.4)
                        func connect(_ source: CGRect?, _ target: CGRect?) {
                            guard let source, let target else { return }
                            let start = CGPoint(x: source.maxX + 3, y: source.midY)
                            let end = CGPoint(x: target.minX - 3, y: target.midY)
                            guard start.x < end.x else { return }
                            let mid = (start.x + end.x) / 2
                            let path = Path { path in
                                path.move(to: start)
                                path.addCurve(to: end, control1: CGPoint(x: mid, y: start.y),
                                              control2: CGPoint(x: mid, y: end.y))
                            }
                            context.stroke(path, with: .color(color), lineWidth: 1.25)
                        }
                        connect(device, project)
                        connect(project ?? device, endpoint)
                    }
                }
            }
        }
    }

    @ViewBuilder private func origin(_ row: Endpoint) -> some View {
        if let device = row.device {
            Label(device.displayName, systemImage: DevicePresentation.symbol(for: device.platform))
        }
        if let project = row.session.projectLabel, !project.isEmpty {
            Label(project, systemImage: "folder")
        }
    }

    @ViewBuilder private var deviceTools: some View {
        let sources = snapshot.devices.filter { device in
            !(device.periods?[snapshot.selection.rawValue]?.clientEntries.isEmpty ?? true)
        }
        if sources.isEmpty {
            Text("No sessions in this period").font(.subheadline).foregroundStyle(.secondary)
        } else {
            ForEach(sources) { device in
                VStack(alignment: .leading, spacing: 4) {
                    Label(device.displayName, systemImage: DevicePresentation.symbol(for: device.platform))
                        .font(.subheadline.weight(.semibold))
                    ForEach((device.periods?[snapshot.selection.rawValue]?.clientEntries ?? []).prefix(3)) { tool in
                        HStack(spacing: 8) {
                            Image(systemName: "arrow.turn.down.right").foregroundStyle(.secondary)
                            ProviderMark(provider: tool.id, size: 16, isClient: true)
                            Text(verbatim: ClientPresentation.displayName(for: tool.id))
                        }
                        .font(.caption)
                    }
                }
                .accessibilityElement(children: .combine)
            }
        }
    }
}

private struct DashboardSkyline: View {
    let model: HeatmapModel
    let readings: [Date: HistoryDay]
    let leaders: [Date: String]
    let metric: TrendMetric
    let currency: AppCurrency
    let fitsPanel: Bool
    let streak: Double?
    @Environment(\.tokenUnits) private var tokenUnits
    @Environment(\.locale) private var locale
    @State private var selected: Date?
    @Environment(\.colorScheme) private var scheme
    @SceneStorage("dashboard.skyline.toolColors") private var toolColors = false
    @State private var yaw = 0.26
    @State private var pitch = 0.54
    @State private var zoom = 1.0
    @GestureState private var rotation = CGSize.zero
    @GestureState private var magnification = 1.0

    init(model: HeatmapModel, days: [HistoryDay], metric: TrendMetric, currency: AppCurrency, fitsPanel: Bool, streak: Double?) {
        self.model = model
        self.metric = metric
        self.currency = currency
        self.fitsPanel = fitsPanel
        self.streak = streak
        let byDate = Dictionary(days.compactMap { day in day.localDateValue.map { ($0, day) } },
                                uniquingKeysWith: { _, last in last })
        readings = byDate
        leaders = byDate.compactMapValues { day in
            day.perClient?.compactMap { client, amounts -> (String, Double)? in
                guard let value = metric == .tokens ? amounts.tokens : amounts.cost, value > 0 else { return nil }
                return (client, value)
            }.max { lhs, rhs in lhs.1 == rhs.1 ? lhs.0 > rhs.0 : lhs.1 < rhs.1 }?.0
        }
    }

    private struct Tower {
        let cell: HeatmapModel.Cell
        let depth: CGFloat
        let top: Path
        let left: Path
        let right: Path
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                if let date = selected, let cell = model.cell(on: date) {
                    Text(readout(cell)).font(.footnote.monospacedDigit())
                } else {
                    Text("\(model.activeDays) active days").font(.footnote).foregroundStyle(.secondary)
                    if fitsPanel, let streak {
                        Spacer()
                        HStack {
                            Text("Current streak")
                            Text("\(Int(streak)) days")
                        }
                        .font(.footnote)
                        .accessibilityElement(children: .combine)
                    }
                }
            }
            if fitsPanel {
                plot.frame(minHeight: 0, maxHeight: .infinity)
            } else {
                plot.aspectRatio(3.1, contentMode: .fit).frame(minHeight: 125)
            }
            HStack {
                Picker("Skyline color", selection: $toolColors) {
                    Text("Heat").tag(false)
                    Text("Top tool").tag(true)
                }
                .pickerStyle(.segmented)
                .frame(maxWidth: 200)
                Spacer()
                Button {
                    yaw = 0.26
                    pitch = 0.54
                    zoom = 1
                    selected = nil
                } label: {
                    Image(systemName: "arrow.counterclockwise").frame(minWidth: 44, minHeight: 44)
                }
                .accessibilityLabel("Reset view")
            }
            if toolColors {
                let counts = Dictionary(grouping: model.weeks.flatMap(\.cells).compactMap { leaders[$0.date] }, by: { $0 })
                let top = counts.keys.sorted {
                    let a = counts[$0]?.count ?? 0, b = counts[$1]?.count ?? 0
                    return a == b ? $0 < $1 : a > b
                }.prefix(5)
                if !top.isEmpty {
                    LazyVGrid(columns: [GridItem(.adaptive(minimum: 95), alignment: .leading)], alignment: .leading) {
                        ForEach(top, id: \.self) { client in
                            HStack(spacing: 4) {
                                Circle().fill(ClientPresentation.color(for: client)).frame(width: 7, height: 7)
                                Text(verbatim: ClientPresentation.displayName(for: client)).font(.caption)
                            }
                        }
                    }
                }
            }
        }
    }

    private var plot: some View {
        GeometryReader { proxy in
            let angle = yaw - rotation.width * 0.007
            let tilt = min(1.3, max(0.18, pitch + rotation.height * 0.006))
            let scene = project(in: proxy.size, angle: angle, tilt: tilt, zoom: clampedZoom(zoom * magnification))
            let towers = scene.towers
            Canvas { context, _ in
                context.fill(scene.floor, with: .color(.secondary.opacity(0.06)))
                context.stroke(scene.floor, with: .color(.secondary.opacity(0.22)), lineWidth: 0.6)
                for tower in towers {
                    let color = color(for: tower.cell)
                    context.fill(tower.right, with: .color(color.opacity(0.55)))
                    context.fill(tower.left, with: .color(color.opacity(0.78)))
                    context.fill(tower.top, with: .color(color))
                    if selected == tower.cell.date { context.stroke(tower.top, with: .color(.primary), lineWidth: 1.5) }
                }
                for (date, position) in scene.months {
                    let title = Text(date, format: .dateTime.month(.abbreviated).locale(locale))
                        .font(.caption2).foregroundStyle(.secondary)
                    context.draw(title, at: position, anchor: .top)
                }
            }
            .clipped()
            .contentShape(.rect)
            .gesture(DragGesture(minimumDistance: 10)
                .updating($rotation) { value, state, _ in state = value.translation }
                .onEnded { value in
                    yaw -= value.translation.width * 0.007
                    pitch = min(1.3, max(0.18, pitch + value.translation.height * 0.006))
                })
            .simultaneousGesture(MagnifyGesture()
                .updating($magnification) { value, scale, _ in scale = value.magnification }
                .onEnded { value in zoom = clampedZoom(zoom * value.magnification) })
            .onTapGesture { point in
                selected = towers.last { $0.top.contains(point) || $0.left.contains(point) || $0.right.contains(point) }?.cell.date
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Activity skyline")
        .accessibilityValue(selected.flatMap { model.cell(on: $0) }.map(readout) ?? String(localized: "\(model.activeDays) active days"))
        .accessibilityAdjustableAction { direction in
            let cells = model.weeks.flatMap(\.cells).filter(\.hasData)
            guard !cells.isEmpty else { return }
            let index = cells.firstIndex { $0.date == selected } ?? cells.count
            selected = cells[max(0, min(cells.count - 1, index + (direction == .increment ? 1 : -1)))].date
        }
    }

    private func readout(_ cell: HeatmapModel.Cell) -> String {
        let value: String
        if metric == .tokens {
            value = MetricFormatter.tokens(cell.tokens, units: tokenUnits, locale: locale)
        } else {
            let day = readings[cell.date]
            value = MetricFormatter.historyCostFromUSD(cell.cost, unpricedTokens: day?.unpricedTokens, currency: currency)
        }
        let date = cell.date.formatted(.dateTime.year().month(.abbreviated).day().locale(locale))
        let tool = toolColors ? leaders[cell.date].map(ClientPresentation.displayName(for:)) : nil
        return [date, value, tool].compactMap { $0 }.joined(separator: " · ")
    }

    private func color(for cell: HeatmapModel.Cell) -> Color {
        guard cell.intensity > 0 else { return .secondary.opacity(cell.hasData ? 0.28 : 0.09) }
        if toolColors, let tool = leaders[cell.date] { return ClientPresentation.color(for: tool) }
        let level = Double(cell.intensity)
        return scheme == .dark
            ? Color(red: (60 + level * 30) / 255, green: (150 + level * 20) / 255, blue: 1)
            : Color(hue: 0.57, saturation: 0.32 + level * 0.14, brightness: 0.91 - level * 0.06)
    }

    private func clampedZoom(_ value: Double) -> Double { min(3, max(0.8, value)) }

    private func project(in size: CGSize, angle: Double, tilt: Double, zoom: Double)
        -> (towers: [Tower], floor: Path, months: [(Date, CGPoint)]) {
        let weeks = Double(model.weeks.count)
        let c = cos(angle), s = sin(angle)
        let elevation = sin(tilt), vertical = cos(tilt)
        let spanX = weeks * abs(c) + 7 * abs(s)
        let spanY = (weeks * abs(s) + 7 * abs(c)) * elevation
        let maxHeight = 5.0
        let widthScale = (size.width - 16) / spanX
        let heightScale = min(widthScale, (size.height - 25) / (spanY + maxHeight * vertical)) * zoom
        // The fixed-height panel keeps the annual timeline wide while fitting depth and tower heights vertically.
        // Cap the horizontal scale at one year's width so turning the calendar edge-on still foreshortens it.
        let horizontalScale = fitsPanel ? min(widthScale, (size.width - 16) / weeks) * zoom : heightScale
        guard heightScale > 0, horizontalScale > 0 else { return ([], Path(), []) }
        func point(_ x: Double, _ z: Double, _ height: Double) -> CGPoint {
            CGPoint(x: size.width / 2 + (x * c - z * s) * horizontalScale,
                    y: size.height / 2 - 8 + ((x * s + z * c) * elevation + (maxHeight / 2 - height) * vertical) * heightScale)
        }
        func face(_ a: CGPoint, _ b: CGPoint, _ c: CGPoint, _ d: CGPoint) -> Path {
            Path { path in
                path.addLines([a, b, c, d])
                path.closeSubpath()
            }
        }
        var towers = [Tower]()
        for week in model.weeks {
            for (row, cell) in week.cells.enumerated() where !cell.isFuture {
                let x = Double(week.index) - weeks / 2 + 0.5, z = Double(row) - 3
                let value = metric == .tokens ? cell.tokens : cell.cost
                let height = value > 0 && model.peakValue > 0 ? 0.5 + (maxHeight - 0.5) * pow(value / model.peakValue, 0.65) : 0.12
                let dx = s >= 0 ? 0.4 : -0.4, dz = c >= 0 ? 0.4 : -0.4
                let far = point(x - dx, z - dz, height), near = point(x + dx, z + dz, height)
                let left = point(x - dx, z + dz, height), right = point(x + dx, z - dz, height)
                let ground = point(x + dx, z + dz, 0)
                towers.append(Tower(cell: cell, depth: x * s + z * c,
                    top: face(far, right, near, left),
                    left: face(left, near, ground, point(x - dx, z + dz, 0)),
                    right: face(right, near, ground, point(x + dx, z - dz, 0))))
            }
        }
        let floor = face(point(-weeks / 2, -3.5, 0), point(weeks / 2, -3.5, 0),
                         point(weeks / 2, 3.5, 0), point(-weeks / 2, 3.5, 0))
        let edge = c < 0 ? -4.0 : 4.0
        let monthStarts = model.weeks.compactMap { week -> (Date, CGPoint)? in
            guard let start = week.cells.first(where: { !$0.isFuture && Calendar.current.component(.day, from: $0.date) == 1 }) else { return nil }
            return (start.date, point(Double(week.index) + 0.5 - weeks / 2, edge, 0))
        }.sorted { $0.1.x < $1.1.x }
        var months: [(Date, CGPoint)] = []
        for (date, pos) in monthStarts where pos.x > 12 && pos.x < size.width - 12 {
            if pos.x - (months.last?.1.x ?? -.infinity) >= 32 { months.append((date, pos)) }
        }
        return (towers.sorted { $0.depth < $1.depth }, floor, months)
    }
}
