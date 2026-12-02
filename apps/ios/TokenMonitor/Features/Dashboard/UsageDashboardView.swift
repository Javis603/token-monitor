import SwiftUI

enum DashboardWidth {
    case compact, regular, wide

    static func resolve(width: CGFloat, accessibility: Bool) -> Self {
        if accessibility || width < 720 { return .compact }
        return width < 1040 ? .regular : .wide
    }
}

struct UsageDashboardView: View {
    @Environment(TokenMonitorStore.self) private var store
    @Environment(\.dynamicTypeSize) private var dynamicType

    @State private var period = DashboardPeriod.today
    @State private var deviceID: String?
    @State private var showsTrends = false
    @AppStorage("dashboardShowsVelocity") private var showsVelocity = true
    @AppStorage("dashboardShowsQuotas") private var showsQuotas = true

    var body: some View {
        GeometryReader { window in
            let layout = DashboardWidth.resolve(width: window.size.width, accessibility: dynamicType.isAccessibilitySize)
            let inset: CGFloat = layout == .compact ? 14 : DesignTokens.screenPadding
            let width = max(0, window.size.width - 2 * inset)
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    controls(layout: layout)
                    ConnectionStatusNotice(phase: store.connectionNoticePhase) {
                        Task { await store.refresh() }
                    }
                    DashboardScopeReader(period: period, deviceID: deviceID) { snapshot in
                        if showsTrends {
                            DashboardTrends(history: snapshot.history, columns: layout == .wide ? 2 : 1)
                        } else {
                            overview(snapshot, layout: layout, width: width)
                        }
                    }
                }
                .padding(.horizontal, inset)
                .padding(.vertical, 12)
            }
            .refreshable { await store.refresh() }
        }
        .background { AppBackground() }
        .navigationTitle("Usage Dashboard")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Button("Refresh", systemImage: "arrow.clockwise") {
                        Task { await store.refresh() }
                    }
                    if !showsTrends {
                        Toggle("Live velocity", isOn: $showsVelocity)
                        Toggle("Limits", isOn: $showsQuotas)
                    }
                } label: {
                    Label("Dashboard settings", systemImage: "slider.horizontal.3")
                }
            }
        }
        .onChange(of: store.stats?.sortedDevices.map(\.id)) { _, devices in
            if let deviceID, let devices, !devices.contains(deviceID) { self.deviceID = nil }
        }
    }

    @ViewBuilder
    private func controls(layout: DashboardWidth) -> some View {
        if layout == .wide {
            HStack(spacing: 16) {
                deviceSelector.frame(maxWidth: 220, alignment: .leading)
                if !showsTrends {
                    Picker("Period", selection: $period) { periods(short: true) }
                        .pickerStyle(.segmented)
                }
                Spacer(minLength: 0)
                pagePicker.frame(maxWidth: 200)
            }
        } else {
            VStack(alignment: .leading, spacing: 8) {
                let row = dynamicType.isAccessibilitySize
                    ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
                    : AnyLayout(HStackLayout(spacing: 12))
                row {
                    deviceSelector.frame(maxWidth: .infinity, alignment: .leading)
                    pagePicker.frame(maxWidth: dynamicType.isAccessibilitySize ? .infinity : 180)
                }
                if !showsTrends {
                    if layout == .regular {
                        Picker("Period", selection: $period) { periods(short: true) }
                            .pickerStyle(.segmented)
                    } else {
                        Picker("Period", selection: $period) { periods(short: false) }
                            .pickerStyle(.menu)
                    }
                }
            }
        }
    }

    private var deviceSelector: some View {
        Menu {
            Picker("Devices", selection: $deviceID) {
                Text("All devices").tag(nil as String?)
                ForEach(store.stats?.sortedDevices ?? []) { device in
                    Text(verbatim: device.displayName).tag(Optional(device.id))
                }
            }
        } label: {
            Label {
                if let device = store.stats?.sortedDevices.first(where: { $0.id == deviceID }) {
                    Text(verbatim: device.displayName).lineLimit(1)
                } else {
                    Text("All devices")
                }
            } icon: { Image(systemName: "desktopcomputer") }
        }
        .frame(minHeight: DesignTokens.controlHeight)
    }

    private var pagePicker: some View {
        Picker("Usage Dashboard", selection: $showsTrends) {
            Text("Overview").tag(false)
            Text("Trends").tag(true)
        }
        .pickerStyle(.segmented)
    }

    private func periods(short: Bool) -> some View {
        ForEach(DashboardPeriod.allCases) { item in
            let label: String = switch item {
            case .week: "Week"
            case .last7: "7 days"
            case .last30: "30 days"
            case .month: "Month"
            case .allTime: "Total"
            default: item.title
            }
            Text(LocalizedStringKey(short ? label : item.title))
                .accessibilityLabel(Text(LocalizedStringKey(item.title)))
                .tag(item)
        }
    }

    private func overview(_ snapshot: DashboardSnapshot, layout: DashboardWidth, width: CGFloat) -> some View {
        VStack(spacing: 16) {
            band(sideBySide: layout != .compact, width: width, share: layout == .wide ? 0.65 : 0.56, showsSecondary: showsVelocity) {
                DashboardHero(snapshot: snapshot)
            } secondary: {
                DashboardVelocity(snapshot: snapshot)
            }
            .fixedSize(horizontal: false, vertical: layout != .compact && showsVelocity)
            band(sideBySide: layout == .wide, width: width, share: 0.65, showsSecondary: showsQuotas) {
                DashboardActivity(snapshot: snapshot)
            } secondary: {
                DashboardQuotas(snapshot: snapshot)
            }
            DashboardLifetime(summary: snapshot.history.summary)
            band(sideBySide: layout != .compact, width: width, share: 0.5) {
                DashboardWork(snapshot: snapshot)
            } secondary: {
                DashboardAttribution(snapshot: snapshot)
            }
        }
    }

    /// Keeping the same children across layouts preserves an activity selection or camera angle on resize.
    private func band<Primary: View, Secondary: View>(
        sideBySide: Bool, width: CGFloat, share: CGFloat, showsSecondary: Bool = true,
        @ViewBuilder primary: () -> Primary, @ViewBuilder secondary: () -> Secondary
    ) -> some View {
        let gap: CGFloat = 16
        let available = max(0, width - gap)
        let split = sideBySide && showsSecondary
        let primaryWidth = split ? (available * share).rounded(.down) : width
        let pair = split
            ? AnyLayout(HStackLayout(alignment: .top, spacing: gap))
            : AnyLayout(VStackLayout(spacing: gap))
        return pair {
            primary().frame(width: primaryWidth, alignment: .topLeading)
            if showsSecondary {
                secondary().frame(width: split ? available - primaryWidth : width, alignment: .topLeading)
            }
        }
    }
}
