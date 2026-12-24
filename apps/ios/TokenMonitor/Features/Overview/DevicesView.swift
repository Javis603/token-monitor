import SwiftUI

struct DevicesView: View {
    @Environment(TokenMonitorStore.self) private var store

    var body: some View {
        @Bindable var store = store
        let period = store.selectedPeriod
        let devices = store.usageDevices(for: period)
        let maximum = UsageRowPresentation.maximum(devices.map { $0.period(period).totalTokens })
        PageList {
            Section {
                ForEach(devices) { DeviceRow(device: $0, period: period, maximum: maximum) }
            } header: {
                PeriodSectionHeader(store: store)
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
