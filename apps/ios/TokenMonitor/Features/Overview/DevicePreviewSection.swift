import SwiftUI

struct DevicePreviewSection: View {
    @Environment(AppPreferences.self) private var preferences
    @Environment(TokenMonitorStore.self) private var store

    var body: some View {
        PageSection("Devices", route: .attribution(.devices, .tokens)) {
            let period = store.selectedPeriod
            let devices = store.usageDevices(for: period)
            let active = Array(devices.filter { $0.period(period).totalTokens != 0 }.prefix(preferences.homeCount("device")))
            if active.isEmpty {
                CardPlaceholder(title: devices.isEmpty ? "No devices reported" : "No device usage in this period", systemImage: "desktopcomputer")
            } else {
                let maximum = UsageRowPresentation.maximum(active.map { $0.period(period).totalTokens })
                CardRows(items: active) { DeviceRow(device: $0, period: period, maximum: maximum) }
            }
        }
    }
}
