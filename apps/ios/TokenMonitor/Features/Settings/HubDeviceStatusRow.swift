import SwiftUI

struct HubDeviceStatusRow: View {
    let device: DeviceSnapshot

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: DevicePresentation.symbol(for: device.platform))
                .frame(width: 22)
                .foregroundStyle(.secondary)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                Text(device.displayName)
                    .font(.subheadline.weight(.medium))
                if !deviceDetails.isEmpty {
                    Text(verbatim: deviceDetails)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 8)
            VStack(alignment: .trailing, spacing: 3) {
                if let stale = device.stale {
                    Text(stale ? "Offline" : "Online")
                        .font(.caption)
                        .foregroundStyle(Color(uiColor: stale ? .secondaryLabel : .systemGreen))
                }
                if let received = Date.hubTimestamp(from: device.receivedAt) {
                    AgeText(received)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
        }
        .accessibilityElement(children: .combine)
    }

    private var deviceDetails: String {
        let os = [device.osName, device.osVersion]
            .compactMap { $0 }
            .filter { !$0.isEmpty }
            .joined(separator: " ")
        return [os, device.agentVersion.map { "v\($0)" } ?? ""]
            .filter { !$0.isEmpty }
            .joined(separator: " · ")
    }
}
