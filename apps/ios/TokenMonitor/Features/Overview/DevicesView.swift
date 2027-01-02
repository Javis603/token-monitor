import SwiftUI

struct DevicesView: View {
    @Environment(AppPreferences.self) private var preferences
    @Environment(TokenMonitorStore.self) private var store

    let metric: UsageMetric

    var body: some View {
        @Bindable var store = store
        let period = store.selectedPeriod
        let source = store.usageDevices(for: period)
        let devices = metric == .tokens ? source : source.sorted {
            let lhs = $0.period(period).amounts.value(metric) ?? -1
            let rhs = $1.period(period).amounts.value(metric) ?? -1
            return lhs == rhs ? $0.id < $1.id : lhs > rhs
        }
        let maximum = UsageRowPresentation.maximum(devices.map { $0.period(period).amounts.value(metric) })
        PageList {
            Section {
                ForEach(devices) { DeviceRow(device: $0, period: period, maximum: maximum, metric: metric) }
            } header: {
                PeriodSectionHeader(store: store, metric: metric, currency: preferences.currency)
            }
        }
        .overlay {
            if devices.isEmpty { ContentUnavailableView("No devices reported", systemImage: "desktopcomputer") }
        }
        .refreshable { await store.refresh() }
        .periodBar(selection: $store.selectedPeriod)
        .navigationTitle("Devices")
        .navigationBarTitleDisplayMode(.inline)
    }
}
