import SwiftUI

struct DeviceRow: View {
    @Environment(AppPreferences.self) private var preferences
    let device: DeviceSnapshot
    let period: UsagePeriodKey
    let maximum: Double

    var body: some View {
        let usage = device.period(period)
        UsageRow(
            title: device.displayName,
            value: usage.totalTokens.map(MetricFormatter.exactTokens) ?? "—",
            valueDetail: usage.costUsd.flatMap { cost in
                cost.isFinite ? MetricFormatter.compactUsageCost(cost, unpricedTokens: usage.unpricedTokens ?? 0,
                                                                 currency: preferences.currency) : nil
            },
            meter: .init(value: usage.totalTokens, maximum: maximum, color: DesignTokens.usage)
        ) {
            DeviceMark(platform: device.platform)
        } detail: {
            if !system.isEmpty { Text(verbatim: system) }
            HStack(spacing: 4) {
                if let stale = device.stale { Text(stale ? "Offline" : "Online") }
                if let received = Date.hubTimestamp(from: device.receivedAt) {
                    if device.stale != nil { Text(verbatim: "·") }
                    AgeText(received)
                }
            }
        } status: {
            EmptyView()
        }
        .opacity(device.stale == true ? 0.6 : 1)
    }

    private var system: String {
        let version = device.agentVersion.flatMap { $0.isEmpty ? nil : $0.hasPrefix("v") ? $0 : "v" + $0 }
        return [device.osName, device.osVersion, version].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " ")
    }
}

struct DeviceMark: View {
    let platform: String?

    var body: some View {
        if let asset = DevicePresentation.assetName(for: platform) {
            BrandMark(asset: asset)
        } else {
            Image(systemName: DevicePresentation.symbol(for: platform)).resizable().scaledToFit()
        }
    }
}
